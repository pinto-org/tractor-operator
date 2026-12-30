import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { ethers } from "ethers";
import { tractorInterface } from "../src/orders";
import { PINTO_ADDRESS } from "../src/simulation";
import publishedOrder from "./order.json";

// Runs the bot for one cycle against a local server that takes the place of the Pinto API and the RPC.
const PROTOCOL = "0xD1A0D188E861ed9d15773a2F3574a2e94134bA8f";
const GAS_PRICE = 6_000_000n;
const hex = (value: ethers.BigNumberish) => ethers.toQuantity(value);
const words = (...values: bigint[]) =>
	ethers.AbiCoder.defaultAbiCoder().encode(
		values.map(() => "uint256"),
		values,
	);

async function runBot(
	rewards: bigint[],
	env: Record<string, string>,
	{
		reverts = false,
		apiAnswers = Number.POSITIVE_INFINITY,
		until = /^0 orders can be executed|not sent|confirmed in block|Error in monitoring|required|must be/m,
	} = {},
) {
	const wallet = ethers.Wallet.createRandom();
	const sent: ethers.Transaction[] = [];
	const block = {
		number: hex(100),
		hash: ethers.ZeroHash,
		parentHash: ethers.ZeroHash,
		timestamp: hex(Math.floor(Date.now() / 1000)),
		nonce: "0x0000000000000000",
		difficulty: "0x0",
		gasLimit: hex(400_000_000),
		gasUsed: "0x0",
		miner: ethers.ZeroAddress,
		extraData: "0x",
		baseFeePerGas: hex(GAS_PRICE),
		transactions: [],
	};
	const calls: Record<string, string> = {
		[ethers.id("latestRoundData()").slice(0, 10)]: words(
			1n,
			2000n * 10n ** 8n,
			0n,
			0n,
			1n,
		),
		[ethers.id("decimals()").slice(0, 10)]: words(8n),
		[ethers.id("price()").slice(0, 10)]: words(32n, 500_000n),
		[ethers.id("getL1FeeUpperBound(uint256)").slice(0, 10)]: words(10n ** 10n),
	};
	const simulated = () => {
		const reward = rewards.length > 1 ? rewards.shift() : rewards[0];
		const log = tractorInterface.encodeEventLog("InternalBalanceChanged", [
			wallet.address,
			PINTO_ADDRESS,
			reward,
		]);
		const logs = [{ address: PROTOCOL, ...log }];
		return [{ calls: [{ status: "0x1", gasUsed: hex(3_000_000), logs }] }];
	};
	const rpc = (method: string, params: any[]): unknown => {
		switch (method) {
			case "eth_chainId":
				return hex(8453);
			case "eth_blockNumber":
				return hex(100);
			case "eth_getBlockByNumber":
				return block;
			case "eth_gasPrice":
				return hex(GAS_PRICE);
			case "eth_maxPriorityFeePerGas":
				return hex(1_000_000);
			case "eth_call":
				return calls[(params[0].data ?? params[0].input).slice(0, 10)];
			case "eth_simulateV1":
				return simulated();
			case "eth_estimateGas":
				return hex(3_100_000);
			case "eth_getTransactionCount":
				return "0x0";
			case "eth_sendRawTransaction":
				sent.push(ethers.Transaction.from(params[0]));
				return sent[sent.length - 1].hash;
			case "eth_getTransactionReceipt":
				return {
					transactionHash: params[0],
					transactionIndex: "0x0",
					blockHash: ethers.ZeroHash,
					blockNumber: hex(100),
					from: wallet.address,
					to: PROTOCOL,
					cumulativeGasUsed: "0x1",
					gasUsed: "0x1",
					effectiveGasPrice: "0x1",
					logsBloom: "0x",
					logs: [],
					status: reverts ? "0x0" : "0x1",
					type: "0x2",
				};
		}
		throw new Error(`Unexpected method ${method}`);
	};

	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const payload = JSON.parse(body);
		const answer = ({ id, method, params }: any) => ({
			jsonrpc: "2.0",
			id,
			result: rpc(method, params),
		});
		if (request.url === "/tractor/orders" && apiAnswers-- <= 0) {
			response.writeHead(503).end();
			return;
		}
		response.setHeader("Content-Type", "application/json");
		response.end(
			JSON.stringify(
				request.url === "/tractor/orders"
					? { orders: [publishedOrder] }
					: Array.isArray(payload)
						? payload.map(answer)
						: answer(payload),
			),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const bot = spawn(
		process.execPath,
		["--require", "ts-node/register", join(__dirname, "../src/index.ts")],
		{
			// The bot reads .env from its working directory. There is none here.
			cwd: __dirname,
			env: {
				PATH: process.env.PATH,
				RPC_URL: url,
				API_URL: url,
				PRIVATE_KEY: wallet.privateKey,
				CHECK_INTERVAL: "600000",
				...env,
			},
		},
	);
	let output = "";
	try {
		await new Promise<void>((resolve, reject) => {
			const read = (chunk: Buffer) => {
				output += chunk;
				if (until.test(output)) resolve();
			};
			bot.stdout.on("data", read);
			bot.stderr.on("data", read);
			bot.on("exit", () => reject(new Error(`The bot stopped: ${output}`)));
			setTimeout(() => reject(new Error(`Timeout: ${output}`)), 20_000).unref();
		});
	} finally {
		bot.kill();
		server.closeAllConnections();
		server.close();
	}
	return { sent, output };
}

test("a profitable order is executed at the estimated gas price", async () => {
	const { sent, output } = await runBot([500_000n], {
		EXECUTION_MODE: "execute",
	});
	assert.match(output, /confirmed in block 100/);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].to, PROTOCOL);
	assert.equal(sent[0].maxFeePerGas, (GAS_PRICE * 12n) / 10n);
	assert.equal(sent[0].maxPriorityFeePerGas, 1_000_000n);
	const { args } = tractorInterface.parseTransaction(sent[0]) ?? {};
	assert.equal(args?.requisition.blueprintHash, publishedOrder.blueprintHash);
	assert.equal(args?.requisition.signature, publishedOrder.signature);
});

test("no transaction is sent in preview mode", async () => {
	const { sent, output } = await runBot([500_000n], {});
	assert.match(output, /not sent in preview mode/);
	assert.equal(sent.length, 0);
});

test("no transaction is sent for a loss", async () => {
	const { sent, output } = await runBot([1n], { EXECUTION_MODE: "execute" });
	assert.match(output, /^0 orders can be executed with a profit/m);
	assert.equal(sent.length, 0);
});

test("no transaction is sent below the minimum profit", async () => {
	const { sent, output } = await runBot([500_000n], {
		EXECUTION_MODE: "execute",
		MIN_PROFIT_USD: "1",
	});
	assert.match(output, /^0 orders can be executed with a profit/m);
	assert.equal(sent.length, 0);
});

test("no transaction is sent when the profit is gone in the last simulation", async () => {
	const { sent, output } = await runBot([500_000n, 0n], {
		EXECUTION_MODE: "execute",
	});
	assert.match(output, /not sent\. ✅ reward 0\.0 Pinto/);
	assert.equal(sent.length, 0);
});

test("the gas limit leaves room for changes until the transaction is included", async () => {
	const { sent } = await runBot([500_000n], { EXECUTION_MODE: "execute" });
	assert.equal(sent[0].gasLimit, 3_720_000n);
	assert.equal(sent[0].nonce, 0);
});

test("an order is not sent again right after its transaction failed", async () => {
	const { sent, output } = await runBot(
		[500_000n],
		{ EXECUTION_MODE: "execute", CHECK_INTERVAL: "10" },
		{ reverts: true },
	);
	assert.match(output, /not sent, its last transaction failed/);
	assert.equal(sent.length, 1);
});

test("the last orders are used while the API does not answer", async () => {
	// Only the first check gets an answer from the API
	await runBot(
		[500_000n],
		{ CHECK_INTERVAL: "10" },
		{ apiAnswers: 1, until: /using the last ones[^]*not sent in preview/ },
	);
	const failing = await runBot([0n], {}, { apiAnswers: 0 });
	assert.match(failing.output, /Error in monitoring cycle: The Pinto API/);
});
