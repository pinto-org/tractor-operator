import { ethers } from "ethers";

// Block in which Tractor was added to the protocol
const TRACTOR_DEPLOYMENT_BLOCK = 28930876;

const requisitionType =
	"((address publisher, bytes data, bytes32[] operatorPasteInstrs, uint256 maxNonce, uint256 startTime, uint256 endTime) blueprint, bytes32 blueprintHash, bytes signature) requisition";

export const tractorInterface = new ethers.Interface([
	`function tractor(${requisitionType}, bytes operatorData) payable returns (bytes[] results)`,
	`function tractorDynamicData(${requisitionType}, bytes operatorData, (uint256 key, bytes value)[] operatorDynamicData) payable returns (bytes[] results)`,
	"function getPlotsFromAccount(address account, uint256 fieldId) view returns ((uint256 index, uint256 pods)[] plots)",
	"function harvestableIndex(uint256 fieldId) view returns (uint256)",
	`event PublishRequisition(${requisitionType})`,
	"event CancelBlueprint(bytes32 indexed blueprintHash)",
	"event InternalBalanceChanged(address indexed account, address indexed token, int256 delta)",
	"event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export interface Requisition {
	blueprint: {
		publisher: string;
		data: string;
		operatorPasteInstrs: readonly string[];
		maxNonce: bigint;
		startTime: bigint;
		endTime: bigint;
	};
	blueprintHash: string;
	signature: string;
}

/** Order as returned by the Pinto API, https://api.pinto.money/docs */
export interface ApiOrder {
	blueprintHash: string;
	publisher: string;
	data: string;
	operatorPasteInstrs: string[];
	maxNonce: string;
	startTime: string;
	endTime: string;
	signature: string;
}

// The API returns this date for an order without an end time
const NO_END_TIME = 8_640_000_000_000_000;

/** Restores the requisition as it was signed */
export function fromApiOrder(order: ApiOrder): Requisition {
	const endTime = Date.parse(order.endTime);
	return {
		blueprint: {
			publisher: order.publisher,
			data: order.data,
			operatorPasteInstrs: order.operatorPasteInstrs.filter(Boolean),
			maxNonce: BigInt(order.maxNonce),
			startTime: BigInt(Date.parse(order.startTime) / 1000),
			endTime:
				endTime === NO_END_TIME ? ethers.MaxUint256 : BigInt(endTime / 1000),
		},
		blueprintHash: order.blueprintHash,
		signature: order.signature,
	};
}

/** Loads all orders that were not cancelled from the Pinto API */
export async function loadOrdersFromApi(
	apiUrl: string,
): Promise<Requisition[]> {
	const limit = 1000;
	const orders: ApiOrder[] = [];
	for (;;) {
		const response = await fetch(`${apiUrl}/tractor/orders`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ cancelled: false, limit, skip: orders.length }),
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) {
			throw new Error(`The Pinto API answered with status ${response.status}`);
		}
		const page = ((await response.json()) as { orders: ApiOrder[] }).orders;
		orders.push(...page);
		if (page.length < limit) return readOrders(orders);
	}
}

/** Leaves out orders that cannot be read, so that they do not keep the others from being executed */
export function readOrders(orders: ApiOrder[]): Requisition[] {
	return orders.flatMap((order) => {
		try {
			return [fromApiOrder(order)];
		} catch {
			console.error(`${order.blueprintHash}: the order cannot be read`);
			return [];
		}
	});
}

/** Loads all orders that were not cancelled from the events of the protocol */
export async function loadOrdersFromChain(
	provider: ethers.JsonRpcProvider,
	protocolAddress: string,
	fromBlock = TRACTOR_DEPLOYMENT_BLOCK,
): Promise<Requisition[]> {
	const contract = new ethers.Contract(
		protocolAddress,
		tractorInterface,
		provider,
	);
	const [published, cancelled] = await Promise.all([
		contract.queryFilter("PublishRequisition", fromBlock, "latest"),
		contract.queryFilter("CancelBlueprint", fromBlock, "latest"),
	]);
	const cancelledHashes = new Set(cancelled.map((event) => event.topics[1]));
	const orders = new Map<string, Requisition>();
	for (const event of published) {
		const requisition = fromEvent((event as ethers.EventLog).args);
		if (!cancelledHashes.has(requisition.blueprintHash)) {
			orders.set(requisition.blueprintHash, requisition);
		}
	}
	return [...orders.values()];
}

export function fromEvent({ requisition }: ethers.Result): Requisition {
	const { blueprint, blueprintHash, signature } = requisition;
	const { publisher, data, maxNonce, startTime, endTime } = blueprint;
	const operatorPasteInstrs = [...blueprint.operatorPasteInstrs];
	return {
		blueprint: {
			publisher,
			data,
			operatorPasteInstrs,
			maxNonce,
			startTime,
			endTime,
		},
		blueprintHash,
		signature,
	};
}

/** Whether the order can be executed at this time, without data from the operator */
export function isActive({ blueprint }: Requisition, now: number): boolean {
	return (
		blueprint.startTime <= now &&
		blueprint.endTime >= now &&
		blueprint.operatorPasteInstrs.length === 0
	);
}
