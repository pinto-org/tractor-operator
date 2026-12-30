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

## Run the bot

### What you need

- Node.js 22 and [yarn](https://classic.yarnpkg.com/lang/en/docs/install/).
- A new wallet that is only used for this bot. The bot counts on being the only one that sends transactions from it.
- A little ETH on Base in that wallet, for gas. 0.005 ETH is enough for about 50 executions at an average gas price, see [Costs](#costs).
- The address of an RPC for Base that supports `eth_simulateV1`. The public `https://mainnet.base.org` and `https://base-rpc.publicnode.com` do, and are enough to try the bot. They can limit the number of requests, so use your own from an RPC provider to run it for real. The bot sends about 13 requests per check, and up to 4 more for each additional active order.

### 1. Install

```bash
git clone https://github.com/pinto-org/tractor-operator.git
cd tractor-operator
yarn install
cp .env.example .env
```

### 2. Start a preview

Set `OPERATOR_ADDRESS` in `.env` to the address of your wallet, and start the bot:

```bash
yarn start
```

It says `Execution mode: preview`, then lists the open orders for every check, with the reason why an order cannot be executed now or with its reward and estimated profit. Nothing is sent, and no private key is needed.

### 3. Execute orders

Set `PRIVATE_KEY` and `EXECUTION_MODE=execute` in `.env`, and start the bot again with `yarn start`. It now says `Execution mode: execute`. For each order that it executes, it shows `submitted in` with the transaction and then `confirmed in block`.

The tips arrive in the Farm Balance of the wallet in the protocol, so a block explorer does not show them as tokens of the wallet. Connect the wallet to [pinto.money](https://pinto.money) to use them.

### 4. Keep it running

A small Linux server is enough. With systemd, the bot starts again after an error or a restart of the server. Create `/etc/systemd/system/tractor-operator.service`, with your own user and folder:

```ini
[Unit]
Description=Pinto Tractor operator
After=network-online.target
Wants=network-online.target

[Service]
User=pinto
WorkingDirectory=/home/pinto/tractor-operator
ExecStart=/usr/bin/node --require ts-node/register src/index.ts
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
chmod 600 .env                                   # only your user can read the private key
sudo systemctl enable --now tractor-operator     # start, also after a restart of the server
journalctl -u tractor-operator -f                # see what the bot does
```

Run only one bot per wallet.

### 5. Stop it

Press Ctrl+C, or run `sudo systemctl disable --now tractor-operator` on a server. This is safe at any time. A transaction that was already submitted can still be included.

### Costs

Measured on 30 December 2026 on a local copy of Base, with a gas price of 0.006 gwei, ETH at $1,569 and Pinto at $0.062:

| Execution | Gas | Cost |
| --- | --- | --- |
| Plant | 2.2 million | $0.02 |
| Harvest | 2.3 million | $0.02 |
| Mow | 2.4 million | $0.02 |
| Mow, Plant and Harvest | 3.0 million | $0.03 |
| Harvest of 150 listed Plots | 5.5 to 6.1 million | $0.05 to $0.06 |

The gas price changes a lot. In the 60 days before, operators paid between 0.006 and 0.095 gwei, 0.033 on average. At the average, the same executions cost $0.11 to $0.32, and at the highest price $0.33 to $0.92. The 139 executions in that time, all of Sow orders, paid a tip of 6.9 Pinto on average, or $0.43.

An order with a lower tip than the cost of gas is not executed, unless `MIN_PROFIT_USD` is negative. Other operators can be faster. Then they get the tip, and a transaction that was already sent fails and still costs some gas.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `RPC_URL` | required | RPC for Base. It must support `eth_simulateV1`. |
| `PRIVATE_KEY` | | Wallet that executes the orders. Required in execute mode. |
| `OPERATOR_ADDRESS` | | Address to simulate with when there is no `PRIVATE_KEY`. |
| `EXECUTION_MODE` | `preview` | `preview` for simulation only, `execute` to actually send transactions |
| `MIN_PROFIT_USD` | `0` | Lowest estimated profit for which an order is executed |
| `CHECK_INTERVAL` | `10000` | Time between checks in milliseconds. A Mow is only possible in the last five minutes of a Season, so stay below 60000. |
| `ORDER_SOURCE` | `api` | `api` loads the orders from the Pinto API, `chain` from the events of the protocol. `chain` needs an RPC that returns events for any range of blocks. |
| `API_URL` | `https://api.pinto.money` | Pinto API |
| `EXTRA_BLUEPRINTS` | | Other Blueprint contracts, separated by commas |
| `PROTOCOL_ADDRESS` | Pinto on Base | Pinto protocol contract address |

## How it works

### How an order is selected

1. Orders that are cancelled, not active yet, expired, or restricted to other operators are skipped.
2. The others are simulated on the latest block. The simulation fails when the conditions of an order are not met.
3. The reward is the change of the operator's Pinto balance in the simulation. An order that pays its tip to another address has no reward, and a Mow, Plant and Harvest order is rewarded for the actions that it performs.
4. The estimated profit is the reward minus the cost of gas on Base and the fee for Ethereum.
5. In execute mode, orders are executed from the highest to the lowest profit. Each one is simulated again right before, and is not sent if its profit is below `MIN_PROFIT_USD`.

### Mow, Plant and Harvest orders

- An order is executed at most once per Season, for all of its actions that are due at that time. Each action has its own tip.
- A Mow is only possible from 55 minutes after the start of a Season, while the average deltaP is above the minimum of the order.
- The Blueprint finds the Plots to harvest itself, except for an account with more than 500 Plots or more than 50 harvestable Plots. For those, the bot sends a list of up to 150 Plots, the largest first. The rest follows in the next Season.

### When something goes wrong

- If the Pinto API does not answer, the bot goes on with the orders that it loaded before.
- If the RPC does not answer, the check is given up after a minute and the next one starts.
- If a transaction is not confirmed within a minute, for example because the gas price went up, the next one replaces it.
- If a transaction fails, its order is skipped for 10 minutes.

### Development

```bash
yarn run dev    # starts again when a file changes
yarn test
```

## Security Notes

- Never commit your `.env` file containing your private key
- Consider using a hardware wallet or key management solution for production deployments
- The private key in the `.env` file should be for a wallet with only the minimum necessary funds 

## WARNING

This bot has not been tested in production, use at your own risk! Pinto contributors are not responsible for how this code is used.
