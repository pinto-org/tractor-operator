import assert from "node:assert/strict";
import { test } from "node:test";
import { ethers } from "ethers";
import { BLUEPRINTS, blueprintInterface, decodeOrder } from "../src/blueprints";
import { selectCandidates } from "../src/operator";
import {
	type ApiOrder,
	fromApiOrder,
	fromEvent,
	tractorInterface,
} from "../src/orders";
import {
	estimateProfitUsd,
	operatorReward,
	PINTO_ADDRESS,
} from "../src/simulation";
import publishedOrder from "./order.json";

const PROTOCOL = "0xD1A0D188E861ed9d15773a2F3574a2e94134bA8f";
const OPERATOR = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const [SOW, SOW_REFERRAL, , SOW_TIMESTAMP, , CONVERT_UP, MOW_PLANT_HARVEST] =
	Object.keys(BLUEPRINTS);

const farm = new ethers.Interface([
	"function advancedFarm((bytes callData, bytes clipboard)[] data)",
	"function advancedPipe((address target, bytes callData, bytes clipboard)[] pipes, uint256 value)",
]);
const wrap = (...calls: [target: string, callData: string][]) =>
	farm.encodeFunctionData("advancedFarm", [
		[
			[
				farm.encodeFunctionData("advancedPipe", [
					calls.map(([target, callData]) => [target, callData, "0x0000"]),
					0,
				]),
				"0x",
			],
		],
	]);
const call = (name: string, params: unknown) =>
	blueprintInterface.encodeFunctionData(name, [params]);

const opParams = (operators: string[] = []) => [
	operators,
	ethers.ZeroAddress,
	200_000n,
];
const sow = (wait: number, operators?: string[]) => [
	[[0], [9_000_000n, 1n, 2n], 50_000_000n, 3n, 4n, wait, 5n],
	opParams(operators),
];

test("Blueprint addresses have a valid checksum", () => {
	for (const address of Object.keys(BLUEPRINTS)) {
		assert.equal(ethers.getAddress(address), address);
	}
});

test("a published order is restored as it was signed", () => {
	const requisition = fromApiOrder(publishedOrder as ApiOrder);
	const domain = {
		name: "Tractor",
		version: "1.0.0",
		chainId: 8453,
		verifyingContract: PROTOCOL,
	};
	const types = {
		Blueprint: [
			{ name: "publisher", type: "address" },
			{ name: "data", type: "bytes" },
			{ name: "operatorPasteInstrs", type: "bytes32[]" },
			{ name: "maxNonce", type: "uint256" },
			{ name: "startTime", type: "uint256" },
			{ name: "endTime", type: "uint256" },
		],
	};
	assert.equal(
		ethers.TypedDataEncoder.hash(domain, types, requisition.blueprint),
		publishedOrder.blueprintHash,
	);
	assert.equal(decodeOrder(requisition.blueprint.data)?.target, SOW);
});

test("an order is the same from the API and from its event", () => {
	const requisition = fromApiOrder(publishedOrder as ApiOrder);
	const log = tractorInterface.encodeEventLog("PublishRequisition", [
		requisition,
	]);
	const event = tractorInterface.parseLog(log);
	assert.ok(event);
	assert.deepEqual(fromEvent(event.args), requisition);
});

test("an order without an end time gets the maximum back", () => {
	const order = { ...publishedOrder, endTime: "+275760-09-13T00:00:00.000Z" };
	assert.equal(fromApiOrder(order).blueprint.endTime, ethers.MaxUint256);
});

test("Sow orders wait in blocks, timestamp orders in seconds", () => {
	const summary = (target: string, name: string, params: unknown) =>
		decodeOrder(wrap([target, call(name, params)]))?.summary;
	const expected = (wait: string) =>
		`Sow up to 9.0 Pinto at 50.0% or more, ${wait} after Sunrise`;
	assert.equal(summary(SOW, "sowBlueprint", sow(30)), expected("30 blocks"));
	assert.equal(
		summary(SOW_REFERRAL, "sowBlueprintReferral", [sow(31), OTHER]),
		expected("31 blocks"),
	);
	assert.equal(
		summary(SOW_TIMESTAMP, "sowBlueprintTimestamp", sow(32)),
		expected("32 seconds"),
	);
	assert.equal(
		summary(SOW_TIMESTAMP, "sowBlueprintTimestampReferral", [sow(33), OTHER]),
		expected("33 seconds"),
	);
});

test("Convert Up and Mow, Plant and Harvest orders are decoded", () => {
	const convert = decodeOrder(
		wrap([
			CONVERT_UP,
			call("convertUpBlueprint", [
				[
					[0],
					7_000_000n,
					1,
					2,
					true,
					3,
					4,
					5,
					6,
					990_000n,
					900_000n,
					7,
					8,
					9,
					1,
				],
				opParams([OPERATOR]),
			]),
		]),
	);
	assert.equal(
		convert?.summary,
		"Convert up to 7.0 Pinto between $0.9 and $0.99",
	);
	assert.deepEqual(convert?.whitelistedOperators, [OPERATOR]);
	assert.deepEqual(convert?.tips, { base: 200_000n });

	const mow = decodeOrder(
		wrap([
			MOW_PLANT_HARVEST,
			call("mowPlantHarvestBlueprint", [
				[
					5,
					0,
					6,
					[
						[0, 1],
						[1, 2],
					],
					[0],
					3,
					4,
				],
				[opParams([OTHER]), 1n, 2n, 3n],
			]),
		]),
	);
	assert.equal(
		mow?.summary,
		"Mow, Plant and Harvest, minMowAmount 5, minPlantAmount 6, 2 Field(s)",
	);
	assert.deepEqual(mow?.whitelistedOperators, [OTHER]);
	assert.deepEqual(mow?.tips, {
		base: 200_000n,
		mow: 1n,
		plant: 2n,
		harvest: 3n,
	});
});

test("orders for unknown contracts or with several Blueprint calls are skipped", () => {
	const callData = call("sowBlueprint", sow(0));
	assert.equal(decodeOrder("0x"), null);
	assert.equal(decodeOrder("0x12345678"), null);
	assert.equal(decodeOrder(wrap([OTHER, callData])), null);
	assert.ok(decodeOrder(wrap([OTHER, callData]), { [OTHER]: "Extra" }));
	assert.equal(decodeOrder(wrap([SOW, callData], [SOW, callData])), null);
	assert.equal(decodeOrder(wrap([SOW, "0x12345678"])), null);
});

test("only active orders that allow our address are candidates", () => {
	const requisition = (
		operators: string[],
		startTime: bigint,
		endTime: bigint,
	) => ({
		blueprint: {
			publisher: OTHER,
			data: wrap([SOW, call("sowBlueprint", sow(0, operators))]),
			operatorPasteInstrs: [],
			maxNonce: 1n,
			startTime,
			endTime,
		},
		blueprintHash: ethers.ZeroHash,
		signature: "0x",
	});
	const count = (...args: Parameters<typeof requisition>) =>
		selectCandidates([requisition(...args)], BLUEPRINTS, OPERATOR, 100).length;
	assert.equal(count([], 0n, ethers.MaxUint256), 1);
	assert.equal(count([OTHER, OPERATOR], 100n, 100n), 1);
	assert.equal(count([OTHER], 0n, 200n), 0);
	assert.equal(count([], 101n, 200n), 0);
	assert.equal(count([], 0n, 99n), 0);
});

test("the reward is the change of our own Pinto balance", () => {
	const log = (address: string, name: string, args: unknown[]) => ({
		address: address.toLowerCase(),
		...tractorInterface.encodeEventLog(name, args),
	});
	const logs = [
		log(PROTOCOL, "InternalBalanceChanged", [OPERATOR, PINTO_ADDRESS, 500n]),
		log(PROTOCOL, "InternalBalanceChanged", [OPERATOR, PINTO_ADDRESS, -100n]),
		log(PROTOCOL, "InternalBalanceChanged", [OTHER, PINTO_ADDRESS, 1000n]),
		log(PROTOCOL, "InternalBalanceChanged", [OPERATOR, OTHER, 1000n]),
		log(PINTO_ADDRESS, "Transfer", [OTHER, OPERATOR, 30n]),
		log(PINTO_ADDRESS, "Transfer", [OPERATOR, OTHER, 7n]),
		log(OTHER, "Transfer", [OTHER, OPERATOR, 1000n]),
		{ address: PROTOCOL, topics: [ethers.ZeroHash], data: "0x" },
	];
	assert.equal(operatorReward(logs, OPERATOR, PROTOCOL), 423n);
});

test("the profit counts gas and the fee for Ethereum", () => {
	const market = {
		ethUsd: 2000,
		pintoUsd: 0.5,
		gasPrice: 10n ** 7n,
		priorityFee: 0n,
	};
	// $0.10 reward, 0.00003 ETH for gas and 0.00001 ETH for Ethereum
	const profit = estimateProfitUsd(200_000n, 3_000_000n, 10n ** 13n, market);
	assert.ok(Math.abs(profit - 0.02) < 1e-9, `${profit}`);
});
