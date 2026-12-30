import { ethers } from "ethers";

/**
 * Blueprint contracts that orders are signed for, on Base. Orders for other contracts are skipped, unless
 * their address is added with EXTRA_BLUEPRINTS.
 */
export const BLUEPRINTS: Record<string, string> = {
	"0x0d5ce2b3bC4518a3bB1d87bf082Ea2e9Cb836b99": "Sow",
	"0x7Ce3e74BF8dD4e6ca363fF9dc12318d841be5aD1": "Sow with referral",
	"0xE82c3291bE858fBE623A76E273d675B9Ae049bbB": "Sow with redemption",
	"0x81Da894078CD9B0b2605872341bA78f1271B034a": "Sow by timestamp",
	"0x87fFA775c6c68c452cA6C8baABB381760F0E0845":
		"Sow with redemption by timestamp",
	"0xfb90D736384F4F8CBCD50A272289d530664A6aF7": "Convert Up",
	"0x35ac5018678a4b385c7789DfBe1FDfbDA300d293": "Mow, Plant and Harvest",
};

const farmInterface = new ethers.Interface([
	"function advancedFarm((bytes callData, bytes clipboard)[] data) payable returns (bytes[] results)",
	"function advancedPipe((address target, bytes callData, bytes clipboard)[] pipes, uint256 value) payable returns (bytes[] results)",
]);

const sowParams = (delay: string) =>
	`(uint8[] sourceTokenIndices, (uint256 totalAmountToSow, uint256 minAmountToSowPerSeason, uint256 maxAmountToSowPerSeason) sowAmounts, uint256 minTemp, uint256 maxPodlineLength, uint256 maxGrownStalkPerBdv, uint256 ${delay}, uint256 slippageRatio) sowParams`;
const opParams =
	"(address[] whitelistedOperators, address tipAddress, int256 operatorTipAmount)";
const sowByBlock = `(${sowParams("runBlocksAfterSunrise")}, ${opParams} opParams)`;
const sowBySecond = `(${sowParams("runSecondsAfterSunrise")}, ${opParams} opParams)`;

export const blueprintInterface = new ethers.Interface([
	`function sowBlueprintv0(${sowByBlock} params) payable`,
	`function sowBlueprint(${sowByBlock} params) payable`,
	`function sowBlueprintReferral((${sowByBlock} params, address referral) params) payable`,
	`function sowBlueprintTimestamp(${sowBySecond} params) payable`,
	`function sowBlueprintTimestampReferral((${sowBySecond} params, address referral) params) payable`,
	`function convertUpBlueprint(((uint8[] sourceTokenIndices, uint256 totalBeanAmountToConvert, uint256 minBeansConvertPerExecution, uint256 maxBeansConvertPerExecution, bool capAmountToBonusCapacity, uint256 minTimeBetweenConverts, uint256 minConvertBonusCapacity, uint256 maxGrownStalkPerBdv, uint256 grownStalkPerBdvBonusBid, uint256 maxPriceToConvertUp, uint256 minPriceToConvertUp, int256 seedDifference, int256 maxGrownStalkPerBdvPenalty, uint256 slippageRatio, uint8 lowStalkDeposits) convertUpParams, ${opParams} opParams) params) payable`,
	`function mowPlantHarvestBlueprint(((uint256 minMowAmount, uint256 minTwaDeltaB, uint256 minPlantAmount, (uint256 fieldId, uint256 minHarvestAmount)[] fieldHarvestConfigs, uint8[] sourceTokenIndices, uint256 maxGrownStalkPerBdv, uint256 slippageRatio) mowPlantHarvestParams, (${opParams} baseOpParams, int256 mowTipAmount, int256 plantTipAmount, int256 harvestTipAmount) opParams) params) payable`,
]);

/** A Field to harvest, with the lowest amount of Pods for which the order harvests */
export interface HarvestConfig {
	fieldId: bigint;
	minimum: bigint;
}

export interface DecodedOrder {
	/** Blueprint contract that the order calls */
	target: string;
	blueprint: string;
	functionName: string;
	whitelistedOperators: string[];
	/** Tips offered to the operator, in Pinto (6 decimals) */
	tips: Record<string, bigint>;
	/** Fields that the order harvests */
	harvests: HarvestConfig[];
	/** Conditions worth showing in the log */
	summary: string;
}

// Minimum of an action that the publisher did not select
const NEVER = ethers.MaxUint256;

/** Like the Blueprint, keeps the highest minimum of a Field that is listed more than once */
function harvestConfigs(
	configs: { fieldId: bigint; minHarvestAmount: bigint }[],
): HarvestConfig[] {
	const minimums = new Map<bigint, bigint>();
	for (const { fieldId, minHarvestAmount } of configs) {
		const current = minimums.get(fieldId) ?? 0n;
		minimums.set(
			fieldId,
			minHarvestAmount > current ? minHarvestAmount : current,
		);
	}
	return [...minimums].map(([fieldId, minimum]) => ({ fieldId, minimum }));
}

const pinto = (amount: bigint) => `${ethers.formatUnits(amount, 6)} Pinto`;

function describe(
	functionName: string,
	args: ethers.Result,
): Pick<
	DecodedOrder,
	"whitelistedOperators" | "tips" | "harvests" | "summary"
> {
	if (functionName === "mowPlantHarvestBlueprint") {
		const { mowPlantHarvestParams: p, opParams: op } = args;
		const harvests = harvestConfigs(p.fieldHarvestConfigs);
		const actions = [
			p.minMowAmount < NEVER && `Mow for ${pinto(op.mowTipAmount)}`,
			p.minPlantAmount < NEVER && `Plant for ${pinto(op.plantTipAmount)}`,
			harvests.some(({ minimum }) => minimum < NEVER) &&
				`Harvest for ${pinto(op.harvestTipAmount)}`,
		];
		return {
			whitelistedOperators: [...op.baseOpParams.whitelistedOperators],
			// Paid for the actions that an execution performs. The Blueprint does not use operatorTipAmount.
			tips: {
				mow: op.mowTipAmount,
				plant: op.plantTipAmount,
				harvest: op.harvestTipAmount,
			},
			harvests,
			summary: actions.filter(Boolean).join(", "),
		};
	}

	const params = functionName.endsWith("Referral") ? args.params : args;
	const operator = {
		whitelistedOperators: [...params.opParams.whitelistedOperators],
		tips: { base: params.opParams.operatorTipAmount },
		harvests: [],
	};
	if (functionName === "convertUpBlueprint") {
		const p = params.convertUpParams;
		return {
			...operator,
			summary: `Convert up to ${pinto(p.totalBeanAmountToConvert)} between $${ethers.formatUnits(p.minPriceToConvertUp, 6)} and $${ethers.formatUnits(p.maxPriceToConvertUp, 6)}`,
		};
	}

	const p = params.sowParams;
	const wait = functionName.startsWith("sowBlueprintTimestamp")
		? `${p.runSecondsAfterSunrise} seconds`
		: `${p.runBlocksAfterSunrise} blocks`;
	return {
		...operator,
		summary: `Sow up to ${pinto(p.sowAmounts.totalAmountToSow)} at ${ethers.formatUnits(p.minTemp, 6)}% or more, ${wait} after Sunrise`,
	};
}

/**
 * Finds the Blueprint call in the data of an order. Returns null unless the order calls exactly one of the
 * given Blueprints, through one of its known functions, with data that can be read.
 */
export function decodeOrder(
	data: string,
	blueprints: Record<string, string> = BLUEPRINTS,
): DecodedOrder | null {
	try {
		return findOrder(data, blueprints);
	} catch {
		// ethers only reports values that it could not decode when they are read
		return null;
	}
}

function findOrder(
	data: string,
	blueprints: Record<string, string>,
): DecodedOrder | null {
	const farm = parse(farmInterface, data);
	if (farm?.name !== "advancedFarm") return null;

	const orders: DecodedOrder[] = [];
	for (const farmCall of farm.args[0]) {
		const pipe = parse(farmInterface, farmCall.callData);
		if (pipe?.name !== "advancedPipe") continue;
		for (const { target, callData } of pipe.args[0]) {
			if (!blueprints[target]) continue;
			const call = parse(blueprintInterface, callData);
			if (!call) continue;
			orders.push({
				target,
				blueprint: blueprints[target],
				functionName: call.name,
				...describe(call.name, call.args[0]),
			});
		}
	}
	return orders.length === 1 ? orders[0] : null;
}

function parse(iface: ethers.Interface, data: string) {
	try {
		return iface.parseTransaction({ data });
	} catch {
		return null;
	}
}
