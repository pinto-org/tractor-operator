import { ethers } from "ethers";
import * as dotenv from "dotenv";
import { BLUEPRINTS } from "./blueprints";
import { getExecution } from "./harvest";
import {
	type Candidate,
	errorMessage,
	selectCandidates,
	simulateAll,
} from "./operator";
import {
	loadOrdersFromApi,
	loadOrdersFromChain,
	type Requisition,
} from "./orders";
import { getMarketData, type Simulation, simulate } from "./simulation";

// Load environment variables
dotenv.config();

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function numberFromEnv(name: string, defaultValue: number): number {
	const value = Number(process.env[name] || defaultValue);
	if (!Number.isFinite(value)) fail(`${name} must be a number`);
	return value;
}

function addressFromEnv(name: string, value: string): string {
	if (!ethers.isAddress(value)) fail(`${name} must be an address`);
	return ethers.getAddress(value);
}

// Configuration from .env
const {
	RPC_URL = fail("RPC_URL is required in .env file"),
	PRIVATE_KEY,
	EXECUTION_MODE = "preview",
	ORDER_SOURCE = "api",
	API_URL = "https://api.pinto.money",
} = process.env;
const PROTOCOL_ADDRESS = addressFromEnv(
	"PROTOCOL_ADDRESS",
	process.env.PROTOCOL_ADDRESS || "0xD1A0D188E861ed9d15773a2F3574a2e94134bA8f",
);
const CHECK_INTERVAL = numberFromEnv("CHECK_INTERVAL", 10000);
const MIN_PROFIT_USD = numberFromEnv("MIN_PROFIT_USD", 0);
const EXTRA_BLUEPRINTS = (process.env.EXTRA_BLUEPRINTS || "")
	.split(",")
	.map((address) => address.trim())
	.filter(Boolean)
	.map((address) => addressFromEnv("EXTRA_BLUEPRINTS", address));

const execute = EXECUTION_MODE.toLowerCase() === "execute";
if (!execute && EXECUTION_MODE.toLowerCase() !== "preview") {
	fail("EXECUTION_MODE must be preview or execute");
}
if (ORDER_SOURCE !== "api" && ORDER_SOURCE !== "chain") {
	fail("ORDER_SOURCE must be api or chain");
}
if (execute && !PRIVATE_KEY) {
	fail("PRIVATE_KEY is required in .env file to execute orders");
}

const rpc = new ethers.FetchRequest(RPC_URL);
// A request without an answer must not stop the bot for long: a Mow is only possible for five minutes
rpc.timeout = 60_000;
const provider = new ethers.JsonRpcProvider(rpc);
const wallet = PRIVATE_KEY ? new ethers.Wallet(PRIVATE_KEY, provider) : null;
const operator =
	wallet?.address ??
	addressFromEnv(
		"OPERATOR_ADDRESS",
		process.env.OPERATOR_ADDRESS ||
			fail("PRIVATE_KEY or OPERATOR_ADDRESS is required in .env file"),
	);

const blueprints = { ...BLUEPRINTS };
for (const address of EXTRA_BLUEPRINTS) blueprints[address] ??= "Extra";

// Gas limit of a transaction on Base
const MAX_TRANSACTION_GAS = 16_777_216n;
// Time for which an order is skipped after its transaction failed, in milliseconds
const RETRY_DELAY = 10 * 60_000;

let lastOrders: Requisition[] = [];
// Last transaction that was sent. It can still be waiting when the network fee went up.
let lastTransaction: ethers.TransactionResponse | null = null;
// Nonce after the last confirmed transaction. The RPC can be slightly behind.
let nextNonce = 0;
const retryAfter = new Map<string, number>();

function describeResult(result: Simulation): string {
	if (!result.success) return `❌ ${result.error}`;
	return `✅ reward ${ethers.formatUnits(result.reward, 6)} Pinto, gas ${result.gasUsed}, estimated profit $${result.profitUsd.toFixed(6)}`;
}

function isProfitable(
	result: Simulation,
): result is Extract<Simulation, { success: true }> {
	return result.success && result.profitUsd >= MIN_PROFIT_USD;
}

// Loads the orders, or uses the ones from before while they cannot be loaded
async function loadOrders(): Promise<Requisition[]> {
	try {
		lastOrders =
			ORDER_SOURCE === "api"
				? await loadOrdersFromApi(API_URL)
				: await loadOrdersFromChain(provider, PROTOCOL_ADDRESS);
	} catch (error) {
		if (lastOrders.length === 0) throw error;
		console.error(
			`Could not load the orders, using the last ones: ${errorMessage(error)}`,
		);
	}
	return lastOrders;
}

// Finds the orders that can be executed with a profit, the most profitable first
async function findProfitableOrders(): Promise<Candidate[]> {
	const [requisitions, market, block] = await Promise.all([
		loadOrders(),
		getMarketData(provider),
		provider.getBlock("latest"),
	]);
	if (!block) throw new Error("Could not fetch latest block");

	const candidates = selectCandidates(
		requisitions,
		blueprints,
		operator,
		block.timestamp,
	);
	console.log(
		`${requisitions.length} orders, ${candidates.length} active for a known Blueprint and our address. ETH $${market.ethUsd.toFixed(2)}, Pinto $${market.pintoUsd.toFixed(6)}`,
	);

	const results = await simulateAll(
		provider,
		candidates,
		operator,
		PROTOCOL_ADDRESS,
		market,
	);
	for (const { requisition, order, result } of results) {
		console.log(
			`${requisition.blueprintHash} [${order.blueprint}] ${order.summary}\n  ${describeResult(result)}`,
		);
	}
	const profit = ({ result }: { result: Simulation }) =>
		result.success ? result.profitUsd : 0;
	return results
		.filter(({ result }) => isProfitable(result))
		.sort((a, b) => profit(b) - profit(a));
}

// Executes the order, unless it fails or is no longer profitable in a simulation right before
async function executeOrder({ requisition, order }: Candidate): Promise<void> {
	const hash = requisition.blueprintHash;
	if (!execute || !wallet) {
		console.log(`${hash}: not sent in preview mode`);
		return;
	}
	if ((retryAfter.get(hash) ?? 0) > Date.now()) {
		console.log(`${hash}: not sent, its last transaction failed`);
		return;
	}

	const [market, transactionCount, data] = await Promise.all([
		getMarketData(provider),
		provider.getTransactionCount(operator, "latest"),
		getExecution(provider, requisition, order, PROTOCOL_ADDRESS),
	]);
	const nonce = Math.max(transactionCount, nextNonce);
	if (lastTransaction?.nonce === nonce) {
		// It was not confirmed. This one takes its place, for which it has to pay at least 10% more.
		market.gasPrice = replacementFee(
			market.gasPrice,
			lastTransaction.maxFeePerGas,
		);
		market.priorityFee = replacementFee(
			market.priorityFee,
			lastTransaction.maxPriorityFeePerGas,
		);
	}
	const result = await simulate(
		provider,
		data,
		operator,
		PROTOCOL_ADDRESS,
		market,
	);
	if (!isProfitable(result)) {
		console.log(`${hash}: not sent. ${describeResult(result)}`);
		return;
	}

	const call = { from: operator, to: PROTOCOL_ADDRESS, data };
	// "latest" leaves out a transaction that is still waiting. This one takes its place.
	const estimate = await provider.send("eth_estimateGas", [call, "latest"]);
	// The state can change until the transaction is included. Unused gas is not paid.
	const gas = (BigInt(estimate) * 12n) / 10n;
	const tx = await wallet.sendTransaction({
		...call,
		nonce,
		gasLimit: gas < MAX_TRANSACTION_GAS ? gas : MAX_TRANSACTION_GAS,
		maxFeePerGas: market.gasPrice,
		maxPriorityFeePerGas: market.priorityFee,
	});
	lastTransaction = tx;
	console.log(`${hash}: submitted in ${tx.hash}`);
	const receipt = await tx.wait(1, 60_000).catch((error) => {
		if (ethers.isError(error, "CALL_EXCEPTION")) {
			retryAfter.set(hash, Date.now() + RETRY_DELAY);
			nextNonce = tx.nonce + 1;
		}
		throw error;
	});
	nextNonce = tx.nonce + 1;
	console.log(`${hash}: confirmed in block ${receipt?.blockNumber}`);
}

function replacementFee(fee: bigint, previous: bigint | null): bigint {
	const lowest = ((previous ?? 0n) * 9n) / 8n + 1n;
	return fee > lowest ? fee : lowest;
}

// Main monitoring function
async function monitor(): Promise<void> {
	try {
		const orders = await findProfitableOrders();
		console.log(`${orders.length} orders can be executed with a profit`);
		for (const order of orders) {
			// An order that fails must not keep the others from being executed
			await executeOrder(order).catch((error) =>
				console.error(
					`${order.requisition.blueprintHash}: ${errorMessage(error)}`,
				),
			);
		}
	} catch (error) {
		console.error("Error in monitoring cycle:", errorMessage(error));
	}

	// Schedule the next check
	setTimeout(monitor, CHECK_INTERVAL);
}

// Start the monitoring process
console.log(`Bot starting with check interval of ${CHECK_INTERVAL}ms`);
console.log(`Operator address: ${operator}`);
console.log(`Execution mode: ${execute ? "execute" : "preview"}`);
monitor();
