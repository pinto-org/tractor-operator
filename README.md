# Tractor Operator Bot

A Base blockchain monitoring bot that checks if tractor orders can be executed, and execute them.

## Supported orders

| Blueprint | Address |
| --- | --- |
| Sow | `0x0d5ce2b3bC4518a3bB1d87bf082Ea2e9Cb836b99` |
| Sow with referral | `0x7Ce3e74BF8dD4e6ca363fF9dc12318d841be5aD1` |
| Sow with redemption | `0xE82c3291bE858fBE623A76E273d675B9Ae049bbB` |
| Sow by timestamp | `0x81Da894078CD9B0b2605872341bA78f1271B034a` |
| Sow with redemption by timestamp | `0x87fFA775c6c68c452cA6C8baABB381760F0E0845` |
| Convert Up | `0xfb90D736384F4F8CBCD50A272289d530664A6aF7` |
| Mow, Plant and Harvest | `0x35ac5018678a4b385c7789DfBe1FDfbDA300d293` |

Orders for other contracts are skipped. To execute orders for another deployment of these Blueprints, add its address to `EXTRA_BLUEPRINTS`.

## Setup

1. Install dependencies:
```bash
yarn install
```

2. Create a `.env` file:
```bash
cp .env.example .env
```

3. Update the `.env` file:

| Variable | Default | Meaning |
| --- | --- | --- |
| `RPC_URL` | required | RPC for Base. It must support `eth_simulateV1`. |
| `PRIVATE_KEY` | | Wallet that executes the orders. Required in execute mode. |
| `OPERATOR_ADDRESS` | | Address to simulate with when there is no `PRIVATE_KEY`. |
| `EXECUTION_MODE` | `preview` | `preview` for simulation only, `execute` to actually send transactions |
| `MIN_PROFIT_USD` | `0` | Lowest estimated profit for which an order is executed |
| `CHECK_INTERVAL` | `10000` | Time between checks in milliseconds |
| `ORDER_SOURCE` | `api` | `api` loads the orders from the Pinto API, `chain` from the events of the protocol. `chain` needs an RPC that returns events for any range of blocks. |
| `API_URL` | `https://api.pinto.money` | Pinto API |
| `EXTRA_BLUEPRINTS` | | Other Blueprint contracts, separated by commas |
| `PROTOCOL_ADDRESS` | Pinto on Base | Pinto protocol contract address |

## Usage

### Development
```bash
yarn run dev
```

### Production
```bash
yarn run build
yarn start
```

### Tests
```bash
yarn test
```

### How an order is selected

1. Orders that are cancelled, not active yet, expired, or restricted to other operators are skipped.
2. The others are simulated on the latest block. The simulation fails when the conditions of an order are not met.
3. The reward is the change of the operator's Pinto balance in the simulation. An order that pays its tip to another address has no reward, and a Mow, Plant and Harvest order is rewarded for the actions that it performs.
4. The estimated profit is the reward minus the cost of gas on Base and the fee for Ethereum.
5. In execute mode, orders are executed from the highest to the lowest profit. Each one is simulated again right before, and is not sent if its profit is below `MIN_PROFIT_USD`.

### Execution Modes

The bot can operate in two modes:

1. **Preview Mode (`EXECUTION_MODE=preview`)**: The bot will simulate transactions but not actually send them to the blockchain. This is useful for testing and monitoring without spending gas. You'll see the result of each simulation, including error messages for transactions that would fail. This mode only needs `OPERATOR_ADDRESS`, not a private key.

2. **Execute Mode (`EXECUTION_MODE=execute`)**: The bot will both simulate transactions and, if the simulation is successful and profitable, send them to the blockchain. This mode is used when you want the bot to actually perform actions on-chain.

By default, the bot runs in preview mode. To enable execution, set `EXECUTION_MODE=execute` in your `.env` file.

## Security Notes

- Never commit your `.env` file containing your private key
- Consider using a hardware wallet or key management solution for production deployments
- The private key in the `.env` file should be for a wallet with only the minimum necessary funds 

## WARNING

This bot has not been tested in production, use at your own risk! Pinto contributors and not responsible for how this code is used.