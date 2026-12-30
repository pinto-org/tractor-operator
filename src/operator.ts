import type { ethers } from "ethers";
import { type DecodedOrder, decodeOrder } from "./blueprints";
import { getExecution } from "./harvest";
import { isActive, type Requisition } from "./orders";
import { type MarketData, type Simulation, simulate } from "./simulation";

// Number of orders that are simulated at the same time, to stay below the rate limit of the RPC
const BATCH_SIZE = 5;

export interface Candidate {
	requisition: Requisition;
	order: DecodedOrder;
}

/** Orders that the operator could execute at this time, as far as can be known without a simulation */
export function selectCandidates(
	requisitions: Requisition[],
	blueprints: Record<string, string>,
	operator: string,
	now: number,
): Candidate[] {
	const candidates: Candidate[] = [];
	for (const requisition of requisitions) {
		if (!isActive(requisition, now)) continue;
		const order = decodeOrder(requisition.blueprint.data, blueprints);
		if (!order) continue;
		const operators = order.whitelistedOperators;
		if (operators.length > 0 && !operators.includes(operator)) continue;
		candidates.push({ requisition, order });
	}
	return candidates;
}

/** Simulates all candidates. An order whose simulation could not be done counts as not executable. */
export async function simulateAll(
	provider: ethers.JsonRpcProvider,
	candidates: Candidate[],
	operator: string,
	protocolAddress: string,
	market: MarketData,
): Promise<(Candidate & { result: Simulation })[]> {
	const results: (Candidate & { result: Simulation })[] = [];
	for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
		const batch = candidates.slice(i, i + BATCH_SIZE).map(async (candidate) => {
			const { requisition, order } = candidate;
			const result = await getExecution(
				provider,
				requisition,
				order,
				protocolAddress,
			)
				.then((data) =>
					simulate(provider, data, operator, protocolAddress, market),
				)
				.catch(
					(error): Simulation => ({
						success: false,
						error: errorMessage(error),
					}),
				);
			return { ...candidate, result };
		});
		results.push(...(await Promise.all(batch)));
	}
	return results;
}

export function errorMessage(error: unknown): string {
	// ethers puts the answer of the RPC in a nested error
	const e = error as {
		error?: { message?: string };
		shortMessage?: string;
		message?: string;
	};
	return e?.error?.message ?? e?.shortMessage ?? e?.message ?? String(error);
}
