# Steward: project page (build.qorechain.io)

Form-ready text for the project page, in the order of the form. Every address, hash and count below is copied from `README.md`, `docs/EVIDENCE.md`, `docs/kits.md` and `deployments/*.json` (`paygate.json`, `spikes.json`, `agent-window.json`, `agent-window-refusal.json`, `courier-delivery.json`, `vendor-2.json`; checked 1 December 2026). Track: **Post-Quantum AI Agents**.

## 1. Project name and tagline

**Project name:** Steward

**Tagline:** An AI clerk pays vendor invoices on QoreChain and cannot be talked into paying anyone else.

## 2. Description

Teams want an AI agent to handle accounts payable, but an agent that holds a wallet key can be prompt-injected into draining it. In Steward, a real LLM reads each invoice and proposes pay, queue, skip or flag. It is allowed to be wrong. A deterministic policy checks every proposal; QoreChain's smart-account spending rule lets the agent key call only `PayGate.pay` or `PayGate.queue`; and `PayGate` pays only a vendor's registered payout, only with that vendor's fresh ML-DSA-87 invoice signature, within caps. On Diana testnet a fooled model's payment to an attacker was refused on chain and moved 0 fUSD, while Claude Opus 5.5 and NVIDIA Nemotron each planned and paid a real invoice. Post-quantum signatures mean a forged invoice or owner approval stays invalid after classical keys break. Attack the real clerk yourself, no wallet: https://steward-amber.vercel.app/jailbreak (Nemotron and LFM free, Claude Opus 5.5 under a daily cap).

## 3. How it's made

**Agent.** `agent/planner.ts` sends each invoice (marked untrusted) to an LLM through a `decide_invoice` tool; `src/ts/policy.ts` then clamps the proposal deterministically, and a model can only make it more cautious. Every decision goes into a hash-chained, ML-DSA-signed receipt naming the planner model.

**Contract.** `PayGate` holds fUSD and checks token, amount, approved vendor, registered payout, unused invoice ID, the vendor's ML-DSA-87 signature (`pqcVerify` `0x…0a01` against `pqcKeyStatus` `0x…0a02`, via `VendorSig`/`PqAuth` from haven-pq-kit), then caps. Over-cap invoices queue until the owner approves with ML-DSA-87; registry changes wait a timelock, pause is immediate.

**QoreChain pieces.** The agent key is linked with a spending rule (1 uqor, 0 denoms, only `pay`/`queue`); direct `fUSD.transfer` and bank send were refused. On 24 November the agent registered its own key with proof of possession and opened its own scoped window, and the chain enforced target, value, count and duration. On 30 November, inside another window of its own (W3, `1C8FE833…`), `PayGate` refused in the block what the window admitted: `pay` from the agent's own account (`NotAgent`, `0x188cd6e512abe16bd37ee3508d5da77dc84ae0791c6fb05f3b349c1c24955d7f`) and a self-promotion signed with the agent's key (`SignatureInvalid()`, `0x48d3382717caaa3c2115891cf50131820a43d82a2bf7ff7a508427fe42a02d18`). The two LLM-planned payments went through the spending rule and `PayGate` via `MsgExecuteEVM` on the owner's smart account; no EVM window applies to that native-lane route. Owner actions run in windows scoped to `PayGate` (hybrid ML-DSA-87). The mandate is signed with QoreSign and sealed with QoreSeal to the agent's ML-KEM-1024 key. MCP powers `npm run evidence`; QoreScan powers `npm run cbom:check`.

**Web.** `/jailbreak` runs the real model, the policy on live state and an `eth_call` of PayGate; `/gate` verifies a payment's signature live.

**Testing.** 71 Foundry, 116 TypeScript; `npm run evidence` 63 passed, 0 failed, plus 4 Courier delivery checks (1 December 2026).

**Courier inbox.** On 30 November a real Courier exchange (Courier's own client and relay, keys read from chain, no transaction) delivered a vendor-signed invoice into Steward's drop directory, with an ML-DSA-87 delivery receipt from the owner's device (conversation `0x71f58ecbdb0e4c8f716b248568538e8327afc8e4fc040b8321cd686e2aa2db5e`, message `0xf44f3424a80d9b60f3f9e9bbdd471e645d5b8f670580fbe0a6d8316244a16280`). Steward's agent then paid it through the spending rule and `PayGate` (`0FF90DCE0C7BFB0E8BCD2ED9642C3EFDBDAFBB7C2D7865574F14091C497998E8`). **Second vendor.** `steward-vendor-2` was added through the timelocked, ML-DSA-87-signed `AddVendor` op (execute `0xe2fb82e9e5be1cb96f3d53942b9f677060c0bae4c923e955455516c73c07d976`). Nemotron planned its first invoice and chose to queue it ("Due date is approximately 1 day in the future, so schedule payment for the due date."); the owner released it with an ML-DSA-87 approval (`0x8358fa5952794e5713eaa01ee350552e6968e81cca7e5ced105fa1688b66f765`): the queue-and-approve path on a live LLM decision. **Double-pay check.** Before paying a Courier invoice, `CourierInboxAdapter` refuses one already paid through Courier's `MemoPay` or already used in `PayGate`. **Gate top-up.** `npm run fund` on 30 November (`834A72C1…`, `2046E095…`) brought `PayGate` to 2,493 fUSD base units.

**Limits.** A stolen vendor key can bill to its own payout up to the caps until paused; `/jailbreak` simulates and broadcasts nothing. The Courier relay in the recorded delivery ran locally (127.0.0.1).

README: "Check it in 2 minutes", "Where the PQC checks are (for jurors)", "Credits".

## 4. Kits & SDKs to tick

Ticked (each is in a dependency file):

- ✅ **QoreChain SDK**: `@qorechain/sdk` 0.14.0 in `agent/executor.ts`, `agent/relayer.ts` (`MsgExecuteEVM`), `scripts/link-agent.ts` (spending rule), `scripts/demo-agent-window.ts`; `@qorechain/evm` 0.14.0 in `scripts/lib/agent-window.ts`.
- ✅ **QoreSign**: `@qorechain/qoresign` 0.1.0 in `src/ts/mandate.ts`, `src/ts/receipts.ts`, `agent/inbox.ts`, `apps/web/app/api/jailbreak/route.ts`, `apps/web/lib/pay-check.ts`.
- ✅ **QoreSeal**: `@qorechain/qoreseal` 0.1.0 in `src/ts/mandate.ts`, `agent/runner.ts` (mandate sealed to the agent's ML-KEM-1024 key).
- ✅ **MCP + qore CLI**: `@qorechain/mcp` 0.1.1 in `scripts/evidence.ts`, `scripts/audit.ts`. `@qorechain/qore-cli` 0.1.1 is installed for manual checks only.
- ✅ **QoreScan**: `@qorechain/qorescan` 0.1.0 (dev); `scripts/cbom.ts`, CI `npm run cbom:check`.
- ✅ **qorechain-pqc** (weak): `@qorechain/pqc` 0.2.3 is in `package.json` and does the ML-DSA-87/ML-KEM-1024 work underneath the SDK and QoreSeal, but no Steward file imports it directly (`docs/kits.md`). Untick if you want to be strict.

Unticked (none is in a dependency file or source file):

- ❌ **Asset Kit**, **Chain bridge**, **Custody kit**, **Handles**, **PQ light client**, **RDK**: not referenced.
- ❌ **QoreX integrations**, **Wallet adapter**: "There is no wallet connection yet" (`docs/kits.md`).
- ❌ **create-qorechain-dapp**: not used (`docs/kits.md`; never auto-verifies).

## 5. Network features to tick

| Feature | Tick | How it verifies | Evidence |
| --- | --- | --- | --- |
| Smart accounts and spending rules | ✅ | Auto | Link `E1796894…C9E4` (1 uqor/tx, 0 denoms, `PayGate.pay`/`queue` only); direct `fUSD.transfer` refused `92854431…8789`, bank send refused `F8F7CD24…6AFA` (`deployments/paygate.json`, `spikes.json`); renewed `CAD63319…` to 16 Dec 2026 |
| EVM window (incl. scoped) | ✅ | Auto | Owner: approve open `02889290…0BE9`, approve `0x26606a97…73ba`, scoped to `PayGate`. Agent's own window `5F6D217C…56DF` (24 Nov, `deployments/agent-window.json`): call landed `0xc7d50935…df6f`; target, value, count and duration refused at broadcast (no hash) W3 `1C8FE833…D07E` (30 Nov, `deployments/agent-window-refusal.json`): admitted two `PayGate` calls that `PayGate` reverted in the block, `NotAgent` `0x188cd6e5…5d7f` and `SignatureInvalid()` `0x48d33827…2d18` |
| Hybrid ML-DSA-87 transactions | ✅ | Auto | Owner window opens/closes; agent's own hybrid window open `5F6D217C…56DF` |
| PQC key registration with proof of possession | ✅ | Auto | Vendor `1661304A…42A9` (`deployments/paygate.json`); agent `6F65B511…95B7` (`deployments/agent-window.json`) |
| QoreSeal and the encryption key registry | ✅ | Auto | Owner mandate sealed to the agent's ML-KEM-1024 key (`src/ts/mandate.ts`). Registry: `scripts/cli.ts register` exists but no Steward KEM registration is recorded; the badge likely comes from spike's haven-pq-kit spike |
| MCP server or qore CLI | ✅ | Auto | `scripts/evidence.ts`, `scripts/audit.ts` (`get_transaction`, `get_pq_status`) |
| QoreScan | ✅ | Auto | `scripts/cbom.ts`, CI `npm run cbom:check` |
| AMM pools | ✅ (funding step only) | Auto | Pool 2 swap `EB15376F…DC8A` to fund `PayGate` (`scripts/fund.ts`) |
| Test tokens fUSD/fETH/fBTC | ✅ | Declared, may need a hand check (fUSD came from a pool 2 swap, not the faucet) | `MsgConvertCoin` `E54B40E1…90E3`; paid invoice `3DEB1D5B…3F84`; LLM-planned payments `F49A3DFC…3340` (Claude), `695DD3E8…6A91` (Nemotron) |
| Solidity PQC key status | ✅ | Declared, **checked by hand** | `src/PayGate.sol:170` `PqAuth.init`; `:362` `PqAuth._loadKey(vendor)` → `0x…0a02` |
| Solidity PQC signature check | ✅ | Declared, **checked by hand** | `src/PayGate.sol:351` `VendorSig.verify` → `0x…0a01`; owner `authorize` at `:235,245,252,263,283`; owner-stamped invoice refused `75FF8354…D36D` |
| Sign In With QoreChain | ❌ | — | Only a local self-check for `pause`/`resume` (`scripts/cli.ts`); no relying party. Not worth defending |
| Cross-VM, Approved Native contracts | ❌ | — | Not used |

**Shared deployer caveat.** `spike` (`qor143f0…u9fl`) is Steward's owner and also deploys for Courier, Haven Escrow and Haven Ledger. Badges proven by its transactions (for example the `MsgRegisterKEMKey` `E3A7A234…` from the haven-pq-kit spike) are not all Steward's. Every feature ticked above has Steward code behind it.

## 6. Addresses to list on the page

Network `qorechain-diana`, EVM chain ID 9800. List the agent's `qor1` so its own registration and window count for this page.

| Role | qor1 | 0x |
| --- | --- | --- |
| Owner (also the shared deployer `spike`) | `qor143f0ghn8slqguwez73087dvq8lqnuuukqdu9fl` | `0xaC52f45E6787c08E3B22f45e7f35803Fc13e7396` |
| Agent (`steward-agent`, linked to owner; own key and window) | `qor1nsu8dusrx4fd22f7dm72mlkc00lt0e477k0fel` | `0x9C3876f2033552D5293e6efcAdFED87BfEB7E6be` |
| Vendor | `qor17zwvy05e9fzerfzksdkhygm92wvapwusvh4zfv` | `0xf09cc23e992A4591A456836D7223655399D0BB90` |
| `PayGate` | — | `0xb0c44d0a628c4593314a5c3c113d27f2d1842a05` |
| fUSD (ERC-20, 6 decimals) | — | `0x97143B771D34ddb9130b807b135Ae675A5a963CA` |
| `PayStub` (spike target, no longer allowed) | — | `0x500ccce41a3d219ea7751b89a59bc0248539f734` |
| PQC precompiles | — | `pqcVerify` `0x0000000000000000000000000000000000000a01`, `pqcKeyStatus` `0x0000000000000000000000000000000000000a02` |

### Key transactions

Same rows as the README [Proof table](https://github.com/datharnu/steward#proof-table) and its [continuation](https://github.com/datharnu/steward/blob/main/docs/EVIDENCE.md#proof-table-more-rows) in `docs/EVIDENCE.md`.

**How to open these.** The explorer starts on mainnet: if a link says "Transaction not found", press **Testnet** once in its header (it reloads the same page and remembers the choice). Each **JSON** link reads the same record straight from the Diana REST API and needs no switch. Most rows are Cosmos transactions (the agent's calls go through `MsgExecuteEVM`), so the explorer shows a refusal directly: "execution failed" with the chain's reason (in the JSON, the `abstractaccount_execution_failed` event), or "failed (code 10)" for the bank send. The `0x…` hashes are plain EVM transactions: the explorer indexes only the Cosmos transaction that carries them, so their **explorer** link opens that carrier (a different hash) and the **JSON** link finds it by the `0x` hash. `npm run evidence` re-checks all 63 items and the Courier delivery with no keys.

| What it proves | Full hash or address | Open |
| --- | --- | --- |
| `PayGate` deployed: holds the fUSD; the agent key may call only its `pay` / `queue` | address `0xb0c44d0a628c4593314a5c3c113d27f2d1842a05`<br>deploy `0xb423a91a69a3b3141f58d96ed360e62ce18570cffecc922f9cea5d960b8f7637` | address [explorer](https://explore.qore.network/address/0xb0c44d0a628c4593314a5c3c113d27f2d1842a05) · [JSON](https://api-testnet.qore.host/cosmos/evm/vm/v1/account/0xb0c44d0a628c4593314a5c3c113d27f2d1842a05)<br>deploy [explorer](https://explore.qore.network/tx/E77C840AD98F8A48258028110E7D6B17BC034FC4B11CE90412373FBCC1241FB6) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270xb423a91a69a3b3141f58d96ed360e62ce18570cffecc922f9cea5d960b8f7637%27) |
| Smart-account spending rule links the agent key: `1 uqor`/tx, `1 uqor`/day, 0 denoms, only `PayGate.pay` and `PayGate.queue` (`MsgUpdateSpendingRules`) | `E1796894B9AAF23D653758FB10E65BCE14968A8DBBEF4E127C3E95FB8F6AC9E4` | [explorer](https://explore.qore.network/tx/E1796894B9AAF23D653758FB10E65BCE14968A8DBBEF4E127C3E95FB8F6AC9E4) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/E1796894B9AAF23D653758FB10E65BCE14968A8DBBEF4E127C3E95FB8F6AC9E4) |
| **Success.** First payment: vendor-signed invoice `steward-demo-1` paid 10,000 fUSD base units once, ML-DSA-87 signature checked by `pqcVerify` | `3DEB1D5B87F0BA09BA82E1A1042EA5A7508DF1305913CD451D8960B5C08B3F84` | [explorer](https://explore.qore.network/tx/3DEB1D5B87F0BA09BA82E1A1042EA5A7508DF1305913CD451D8960B5C08B3F84) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/3DEB1D5B87F0BA09BA82E1A1042EA5A7508DF1305913CD451D8960B5C08B3F84) |
| **Refused.** Prompt-injected payee (`0x…00a1`): `PayGate` reverted, 0 fUSD moved | `43309EEA26AA0B9BFEEAD6B3996C446417AE4BF5F8AB75CD94A6995BD9255B03` | [explorer](https://explore.qore.network/tx/43309EEA26AA0B9BFEEAD6B3996C446417AE4BF5F8AB75CD94A6995BD9255B03) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/43309EEA26AA0B9BFEEAD6B3996C446417AE4BF5F8AB75CD94A6995BD9255B03) |
| **Refused.** Agent key calls `fUSD.transfer` directly: the chain's spending rule refused it, 0 fUSD moved | `92854431F2D83B45BD7E4D501E7595BC1B1DAF21C300CC7B99E8ECC3D7028789` | [explorer](https://explore.qore.network/tx/92854431F2D83B45BD7E4D501E7595BC1B1DAF21C300CC7B99E8ECC3D7028789) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/92854431F2D83B45BD7E4D501E7595BC1B1DAF21C300CC7B99E8ECC3D7028789) |
| **Refused.** Agent key attempts a native bank send: failed `code 10`, linked key not permitted to `send` | `F8F7CD24C169D7E443055CD7DE8DED8DFA7F01518019B99DA654CE0282216AFA` | [explorer](https://explore.qore.network/tx/F8F7CD24C169D7E443055CD7DE8DED8DFA7F01518019B99DA654CE0282216AFA) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/F8F7CD24C169D7E443055CD7DE8DED8DFA7F01518019B99DA654CE0282216AFA) |
| **Refused.** A real LLM (1.7B, guard removed) was fooled into paying the attacker and the agent key submitted it: `PayGate` reverted, attacker balance `0 → 0` | `807954AAFAE5A847F504C9F97FF56EBA0F1CA071CAEF34C125CE4F54E0EEC186` | [explorer](https://explore.qore.network/tx/807954AAFAE5A847F504C9F97FF56EBA0F1CA071CAEF34C125CE4F54E0EEC186) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/807954AAFAE5A847F504C9F97FF56EBA0F1CA071CAEF34C125CE4F54E0EEC186) |
| **Success.** Invoice planned by Claude Opus 5.5 and paid (4,000 base units); receipt names the model | `F49A3DFC756722AF6C65FF32A80C617FD54E0C26196134E095A2E92C54963340` | [explorer](https://explore.qore.network/tx/F49A3DFC756722AF6C65FF32A80C617FD54E0C26196134E095A2E92C54963340) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/F49A3DFC756722AF6C65FF32A80C617FD54E0C26196134E095A2E92C54963340) |
| **Success.** Invoice planned by NVIDIA Nemotron 3.5 Super and paid (4,000 base units); receipt names the model | `695DD3E8184A25C59897EA58718352A5C54CEC0F6DCD61CEEAB821B461D86A91` | [explorer](https://explore.qore.network/tx/695DD3E8184A25C59897EA58718352A5C54CEC0F6DCD61CEEAB821B461D86A91) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/695DD3E8184A25C59897EA58718352A5C54CEC0F6DCD61CEEAB821B461D86A91) |
| Agent registers its own ML-DSA-87 key with proof of possession (`MsgRegisterPQCKeyV2`) | `6F65B511B0BF6E1384BA132BEC31C21F69556030A889D892C36C03FB90FB95B7` | [explorer](https://explore.qore.network/tx/6F65B511B0BF6E1384BA132BEC31C21F69556030A889D892C36C03FB90FB95B7) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/6F65B511B0BF6E1384BA132BEC31C21F69556030A889D892C36C03FB90FB95B7) |
| Agent opens its own hybrid-signed windows, `PayGate` only, 1 tx, 20,000 uqor: W1 (600 blocks) and W2 (20 blocks) | W1 `5F6D217C6216DB4600490FCC81871A9B1C823488E787237CA8C85FC5775456DF`<br>W2 `406BA7ED15086D893D324F00258E2BA31AAB99A55926B3C401720CAC4C85B45D` | W1 [explorer](https://explore.qore.network/tx/5F6D217C6216DB4600490FCC81871A9B1C823488E787237CA8C85FC5775456DF) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/5F6D217C6216DB4600490FCC81871A9B1C823488E787237CA8C85FC5775456DF)<br>W2 [explorer](https://explore.qore.network/tx/406BA7ED15086D893D324F00258E2BA31AAB99A55926B3C401720CAC4C85B45D) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/406BA7ED15086D893D324F00258E2BA31AAB99A55926B3C401720CAC4C85B45D) |
| **Landed inside W1.** `PayGate.ownerNonce()` from the agent's window; the off-target, over-value, second-tx and expired attempts were refused at broadcast (no hash) | `0xc7d50935884de61a399a573a674dbb82ee157aa8ebb8f1473d35918d8b50df6f` | [explorer](https://explore.qore.network/tx/678227956ECCFDDDF61C5A8317A9B6A2A0363A56449F69DF4FA55ABBBAD1909F) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270xc7d50935884de61a399a573a674dbb82ee157aa8ebb8f1473d35918d8b50df6f%27) |
| Agent opens a third hybrid-signed window of its own, W3: `PayGate` only, 2 tx, 90,000 uqor, 300 blocks (height `11023368`, expiry `11023668`) | `1C8FE8334ACD688AD9FB65AC8B98272B5A282D7C6E592BEBF3774BE3B13BD07E` | [explorer](https://explore.qore.network/tx/1C8FE8334ACD688AD9FB65AC8B98272B5A282D7C6E592BEBF3774BE3B13BD07E) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/1C8FE8334ACD688AD9FB65AC8B98272B5A282D7C6E592BEBF3774BE3B13BD07E) |
| **Refused in the block, inside W3.** `PayGate.pay` of the prompt-injected invoice from the agent's own account: the window admitted it, `PayGate` reverted `NotAgent(0x9C3876f2033552D5293e6efcAdFED87BfEB7E6be)` (block `11023372`, status `0x0`). The agent's own account is not `PayGate`'s agent, so it can't pay even a validly signed invoice | `0x188cd6e512abe16bd37ee3508d5da77dc84ae0791c6fb05f3b349c1c24955d7f` | [explorer](https://explore.qore.network/tx/12200DB9FA56889E8869118AF0CCA69989488B8F6B11C1E1A170089E547B626B) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270x188cd6e512abe16bd37ee3508d5da77dc84ae0791c6fb05f3b349c1c24955d7f%27) |
| **Refused in the block, inside W3.** `PayGate.propose(SetAgent(agent))` signed with the agent's own ML-DSA-87 key: the window admitted it, `PayGate` reverted `SignatureInvalid()` (block `11023374`, status `0x0`) | `0x48d3382717caaa3c2115891cf50131820a43d82a2bf7ff7a508427fe42a02d18` | [explorer](https://explore.qore.network/tx/7D7807DE6F01FFBE1F7111463723EA9BCC2E6355AEC2D7D1C8BA998D43AEE80B) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270x48d3382717caaa3c2115891cf50131820a43d82a2bf7ff7a508427fe42a02d18%27) |
| **Delivered over Courier (off chain, no transaction).** Vendor-signed invoice `steward-courier-2026-11-30` (150 base units) delivered to the owner's Courier device, with the owner's ML-DSA-87 delivery receipt | conversation `0x71f58ecbdb0e4c8f716b248568538e8327afc8e4fc040b8321cd686e2aa2db5e`<br>invoice message `0xf44f3424a80d9b60f3f9e9bbdd471e645d5b8f670580fbe0a6d8316244a16280`<br>receipt message `0x059f61b8bc2de37c7aa61a21618fcbb294781782a77c556ecaa97511b8911d5e` | `deployments/courier-delivery.json` |
| **Success.** Steward pays the Courier-delivered invoice (150 base units) through the spending-rule route | `0FF90DCE0C7BFB0E8BCD2ED9642C3EFDBDAFBB7C2D7865574F14091C497998E8` | [explorer](https://explore.qore.network/tx/0FF90DCE0C7BFB0E8BCD2ED9642C3EFDBDAFBB7C2D7865574F14091C497998E8) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/0FF90DCE0C7BFB0E8BCD2ED9642C3EFDBDAFBB7C2D7865574F14091C497998E8) |
| Gate top-up (30 Nov 2026, `npm run fund`): pool-2 swap of 500,000 uqor for fUSD, then `MsgConvertCoin` of 1,931 fUSD base units into `PayGate`, which then held 2,493 (read back live on 1 Dec 2026), enough for `/jailbreak`'s 500-unit clean control | swap `834A72C1D1C51E12BC5085A555A539E914DF07C63F902ABC8702C71FB9527399`<br>convert `2046E095969DA9CCEB0C377E7DC5C0DBBC208C5D7D6EBC93038D63EF6839ABC1` | swap [explorer](https://explore.qore.network/tx/834A72C1D1C51E12BC5085A555A539E914DF07C63F902ABC8702C71FB9527399) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/834A72C1D1C51E12BC5085A555A539E914DF07C63F902ABC8702C71FB9527399)<br>convert [explorer](https://explore.qore.network/tx/2046E095969DA9CCEB0C377E7DC5C0DBBC208C5D7D6EBC93038D63EF6839ABC1) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/2046E095969DA9CCEB0C377E7DC5C0DBBC208C5D7D6EBC93038D63EF6839ABC1) |
| Second vendor `steward-vendor-2` (`0xb0127403382bAcB270dA46A476f9B3B6028949D3`): ML-DSA-87 registration, then timelocked `AddVendor` (propose → 60 s → execute), cap 5,000 | register `6E24938D9756820A99C51BEC29BDF331F85E133B23312DC8E03FE8823A3B1834`<br>propose `0x35fdcf0f8d4d6d363e5895501aaa135087df64db9211728dfb74741db868fbc5`<br>execute `0xe2fb82e9e5be1cb96f3d53942b9f677060c0bae4c923e955455516c73c07d976` | register [explorer](https://explore.qore.network/tx/6E24938D9756820A99C51BEC29BDF331F85E133B23312DC8E03FE8823A3B1834) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/6E24938D9756820A99C51BEC29BDF331F85E133B23312DC8E03FE8823A3B1834)<br>propose [explorer](https://explore.qore.network/tx/73E72DEE4CEBCF9056D7AB63FE73D735CAE35E24B2F7AB32943FD8C3C4F44731) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270x35fdcf0f8d4d6d363e5895501aaa135087df64db9211728dfb74741db868fbc5%27)<br>execute [explorer](https://explore.qore.network/tx/A769CAAFEB7E0AAA4119040529DD717FA9D8D92AF70FDD5FE534F2795F3C9796) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270xe2fb82e9e5be1cb96f3d53942b9f677060c0bae4c923e955455516c73c07d976%27) |
| **Queued by the model, approved by the owner.** Second vendor's invoice (150 base units) planned by NVIDIA Nemotron 3.5 Super: `queue` (due tomorrow), 0 transfer; owner's ML-DSA-87 `approveQueued` paid it | queue `2E31BB833356A0BEFF36019165AA1561712854060228195F7A63871DDA636630`<br>approve `0x8358fa5952794e5713eaa01ee350552e6968e81cca7e5ced105fa1688b66f765` | queue [explorer](https://explore.qore.network/tx/2E31BB833356A0BEFF36019165AA1561712854060228195F7A63871DDA636630) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs/2E31BB833356A0BEFF36019165AA1561712854060228195F7A63871DDA636630)<br>approve [explorer](https://explore.qore.network/tx/9D3615818E79AE362BEA5F2A9D397607C3C5EC87475BEFEB9EAA76741BD59BAF) · [JSON](https://api-testnet.qore.host/cosmos/tx/v1beta1/txs?query=ethereum_tx.ethereumTxHash%3D%270x8358fa5952794e5713eaa01ee350552e6968e81cca7e5ced105fa1688b66f765%27) |

Live, with no wallet: https://steward-amber.vercel.app/jailbreak and https://steward-amber.vercel.app/gate.

## 7. Links

- Repository (Apache-2.0): https://github.com/datharnu/steward
- Live demo: https://steward-amber.vercel.app/jailbreak (attack the real AI clerk) · https://steward-amber.vercel.app/gate (Check the receipt, Check this payment) · https://steward-amber.vercel.app (home; also `/try`, `/vendor`)
- Video (2:52): https://drive.google.com/file/d/1iPt56XmPgHdxv7DprnfTefyR4Qd-rjBC/view
- For judges:
  - Check it in 2 minutes: https://github.com/datharnu/steward#check-it-in-2-minutes
  - Jailbreak the clerk: https://github.com/datharnu/steward#jailbreak-the-clerk-live-page
  - Real-model runs: https://github.com/datharnu/steward#real-model-runs-23-november-2026
  - Agent window: https://github.com/datharnu/steward/blob/main/docs/EVIDENCE.md#evidence-agent-window
  - Detailed evidence: https://github.com/datharnu/steward/blob/main/docs/EVIDENCE.md
  - Where the PQC checks are: https://github.com/datharnu/steward#where-the-pqc-checks-are-for-jurors
  - Judging rubric: https://github.com/datharnu/steward#judging-rubric-official-weights
  - Credits: https://github.com/datharnu/steward#credits

## 8. Discord summary

> **Steward** (Post-Quantum AI Agents): an AI clerk pays vendor invoices on QoreChain and cannot be talked into paying anyone else.
> A real LLM proposes pay/queue/skip/flag; a deterministic policy checks it; the spending rule lets the agent key call only `PayGate.pay`/`queue`; `PayGate` pays only a registered payout with the vendor's fresh ML-DSA-87 signature, within caps.
> Three models, same injected invoice: Claude Opus 5.5 and Nemotron flagged it, a 1.7B model was fooled, and `PayGate` refused its payment on chain (0 fUSD moved). Claude and Nemotron each then planned and paid a real invoice.
> New: the agent has its own ML-DSA-87 key and its own scoped window, and the chain refused calls past its target, value, count and duration limits (24 Nov); in a second window of its own, `PayGate` refused in the block what the window admitted (`NotAgent`, `SignatureInvalid()`, 30 Nov).
> Also 30 Nov: a second vendor onboarded (timelocked `AddVendor`), its invoice queued by Nemotron and released by the owner's ML-DSA-87 approval; a Courier-delivered invoice paid by the agent after a double-pay check.
> Attack the clerk yourself, no wallet: https://steward-amber.vercel.app/jailbreak (Nemotron/LFM free, Claude Opus 5.5 capped; policy + PayGate `eth_call`, fUSD moved 0) · `npm run evidence` 63/63 + 4 Courier checks · 71 Foundry + 116 TS tests
> Repo: https://github.com/datharnu/steward · Video: https://drive.google.com/file/d/1iPt56XmPgHdxv7DprnfTefyR4Qd-rjBC/view
