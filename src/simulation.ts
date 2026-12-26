import { ethers } from "ethers";
import { type Requisition, tractorInterface } from "./orders";

export const PINTO_ADDRESS = "0xb170000aeeFa790fa61D6e837d1035906839a3c8";

// ETH/USD Price Feed on Base
const ETH_USD_PRICE_FEED_ADDRESS = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";
// BeanstalkPrice contract on Base
const PRICE_ADDRESS = "0x27C6af4B2BA7b306514716a211b30de6dAB293A0";
// Predeployed contract that knows the fee for publishing a transaction to Ethereum
const GAS_PRICE_ORACLE_ADDRESS = "0x420000000000000000000000000000000000000F";
// Upper bound for the size of a transaction without its calldata
const TRANSACTION_OVERHEAD_BYTES = 200;

export interface MarketData {
	ethUsd: number;
	pintoUsd: number;
	/** Price of L2 gas in wei, for the estimate as well as the transaction */
	gasPrice: bigint;
	/** Part of the gas price that goes to the sequencer */
	priorityFee: bigint;
}

export async function getMarketData(
	provider: ethers.JsonRpcProvider,
): Promise<MarketData> {
	const feed = new ethers.Contract(
		ETH_USD_PRICE_FEED_ADDRESS,
		[
			"function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
			"function decimals() view returns (uint8)",
		],
		provider,
	);
	const [round, decimals, price, fees] = await Promise.all([
		feed.latestRoundData(),
		feed.decimals(),
		provider.call({
			to: PRICE_ADDRESS,
			data: ethers.id("price()").slice(0, 10),
		}),
		provider.getFeeData(),
	]);
	if (!fees.gasPrice) throw new Error("The RPC did not return a gas price");
	// Slightly more than the current price, so that a transaction is not stuck when the price goes up
	const gasPrice = (fees.gasPrice * 12n) / 10n;
	const priorityFee = fees.maxPriorityFeePerGas ?? 0n;
	return {
		ethUsd: Number(ethers.formatUnits(round.answer, decimals)),
		// The result is a struct with the price as its first member. Word 0 is the offset of the struct.
		pintoUsd: Number(ethers.formatUnits(ethers.dataSlice(price, 32, 64), 6)),
		gasPrice,
		// ethers falls back to a fee that is far higher than the gas price on Base
		priorityFee: priorityFee < gasPrice ? priorityFee : gasPrice,
	};
}

interface Log {
	address: string;
	topics: string[];
	data: string;
}

/**
 * Change of the operator's Pinto balance, internal and external, according to the logs of an execution.
 * Unlike the tip that an order offers, this is what the operator receives: the tip can go to another address,
 * and Mow, Plant and Harvest orders pay for the actions that were performed.
 */
export function operatorReward(
	logs: Log[],
	operator: string,
	protocolAddress: string,
): bigint {
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	let reward = 0n;
	for (const log of logs) {
		const isProtocol = same(log.address, protocolAddress);
		if (!isProtocol && !same(log.address, PINTO_ADDRESS)) continue;
		const event = tractorInterface.parseLog(log);
		if (isProtocol && event?.name === "InternalBalanceChanged") {
			const { account, token, delta } = event.args;
			if (same(account, operator) && same(token, PINTO_ADDRESS)) {
				reward += delta;
			}
		} else if (!isProtocol && event?.name === "Transfer") {
			if (same(event.args.to, operator)) reward += event.args.value;
			if (same(event.args.from, operator)) reward -= event.args.value;
		}
	}
	return reward;
}

/** Reward minus the cost of gas, in USD */
export function estimateProfitUsd(
	reward: bigint,
	gasUsed: bigint,
	l1Fee: bigint,
	market: MarketData,
): number {
	const rewardUsd = Number(ethers.formatUnits(reward, 6)) * market.pintoUsd;
	const cost = gasUsed * market.gasPrice + l1Fee;
	return rewardUsd - Number(ethers.formatEther(cost)) * market.ethUsd;
}

export type Simulation =
	| { success: false; error: string }
	| { success: true; gasUsed: bigint; reward: bigint; profitUsd: number };

/** Simulates the execution of an order by the operator on the latest block, without sending a transaction */
export async function simulate(
	provider: ethers.JsonRpcProvider,
	requisition: Requisition,
	operator: string,
	protocolAddress: string,
	market: MarketData,
): Promise<Simulation> {
	const data = tractorInterface.encodeFunctionData("tractor", [
		requisition,
		"0x",
	]);
	const oracle = new ethers.Contract(
		GAS_PRICE_ORACLE_ADDRESS,
		[
			"function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)",
		],
		provider,
	);
	const [[block], l1Fee] = await Promise.all([
		provider.send("eth_simulateV1", [
			{
				blockStateCalls: [
					{ calls: [{ from: operator, to: protocolAddress, data }] },
				],
			},
			"latest",
		]),
		oracle.getL1FeeUpperBound(
			ethers.dataLength(data) + TRANSACTION_OVERHEAD_BYTES,
		),
	]);
	const call = block.calls[0];
	if (BigInt(call.status) !== 1n) {
		return { success: false, error: call.error?.message ?? "reverted" };
	}
	const gasUsed = BigInt(call.gasUsed);
	const reward = operatorReward(call.logs, operator, protocolAddress);
	return {
		success: true,
		gasUsed,
		reward,
		profitUsd: estimateProfitUsd(reward, gasUsed, l1Fee, market),
	};
}
