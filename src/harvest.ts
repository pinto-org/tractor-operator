import { ethers } from "ethers";
import type { DecodedOrder, HarvestConfig } from "./blueprints";
import { type Requisition, tractorInterface } from "./orders";

// Limits of the Mow, Plant and Harvest Blueprint. It finds the Plots to harvest itself, but for an account with
// more Plots, or with more harvestable Plots, it only harvests those that the operator lists.
const MAX_PLOTS_TO_SCAN = 500;
const MAX_PLOTS_TO_HARVEST = 50;
// The Blueprint looks for the list of a Field under this key plus the id of the Field
const HARVEST_DATA_KEY = BigInt(
	ethers.id("MowPlantHarvestBlueprint.harvestData"),
);
/** Most Plots to list for one execution, to stay below the gas limit of a transaction */
export const MAX_LISTED_PLOTS = 150;

export interface FieldPlots extends HarvestConfig {
	plots: { index: bigint; pods: bigint }[];
	harvestableIndex: bigint;
}

/** Data for the Blueprint, as the protocol takes it in `tractorDynamicData` */
export interface ContractData {
	key: bigint;
	value: string;
}

/**
 * Lists the Plots for the Fields in which the Blueprint does not find them itself. The largest amounts come
 * first, the others can be harvested in the next Season. A Field below the minimum of the order gets no list,
 * because a harvest below the minimum would revert the whole execution.
 */
export function listPlots(fields: FieldPlots[]): ContractData[] {
	const lists: ContractData[] = [];
	let remaining = MAX_PLOTS_TO_HARVEST;
	let remainingListed = MAX_LISTED_PLOTS;
	for (const { fieldId, minimum, plots, harvestableIndex } of fields) {
		const harvestable = plots
			.filter(({ index }) => index < harvestableIndex)
			.map(({ index, pods }) => {
				const front = harvestableIndex - index;
				return { index, pods: front < pods ? front : pods };
			});
		const total = (list: typeof harvestable) =>
			list.reduce((sum, { pods }) => sum + pods, 0n);

		// Same decision as in the Blueprint
		const findsPlots =
			plots.length <= MAX_PLOTS_TO_SCAN &&
			remaining > 0 &&
			harvestable.length <= remaining;
		if (findsPlots) {
			if (total(harvestable) >= minimum) remaining -= harvestable.length;
			continue;
		}

		const listed = harvestable
			.sort((a, b) => (a.pods < b.pods ? 1 : a.pods > b.pods ? -1 : 0))
			.slice(0, remainingListed);
		if (listed.length === 0 || total(listed) < minimum) continue;
		remainingListed -= listed.length;
		lists.push({
			key: HARVEST_DATA_KEY + fieldId,
			value: ethers.AbiCoder.defaultAbiCoder().encode(
				["uint256[]"],
				[listed.map(({ index }) => index)],
			),
		});
	}
	return lists;
}

/** Encodes the call that executes the order */
export function encodeExecution(
	requisition: Requisition,
	contractData: ContractData[],
): string {
	return contractData.length === 0
		? tractorInterface.encodeFunctionData("tractor", [requisition, "0x"])
		: tractorInterface.encodeFunctionData("tractorDynamicData", [
				requisition,
				"0x",
				contractData,
			]);
}

/** Encodes the call that executes the order now, with a list of Plots if the Blueprint needs one */
export async function getExecution(
	provider: ethers.JsonRpcProvider,
	requisition: Requisition,
	order: DecodedOrder,
	protocolAddress: string,
): Promise<string> {
	const protocol = new ethers.Contract(
		protocolAddress,
		tractorInterface,
		provider,
	);
	const { publisher } = requisition.blueprint;
	const fields = await Promise.all(
		order.harvests.map(async (harvest): Promise<FieldPlots> => {
			const [plots, harvestableIndex] = await Promise.all([
				protocol.getPlotsFromAccount(publisher, harvest.fieldId),
				protocol.harvestableIndex(harvest.fieldId),
			]);
			return { ...harvest, plots: [...plots], harvestableIndex };
		}),
	);
	return encodeExecution(requisition, listPlots(fields));
}
