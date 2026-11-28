# Steward: project page (build.qorechain.io)

Form-ready text for the project page, in the order of the form. Every address, hash and count below is copied from `README.md`, `docs/kits.md` and `deployments/*.json` (`paygate.json`, `spikes.json`, `agent-window.json`; checked 24 November 2026). Track: **Post-Quantum AI Agents**.

## 1. Project name and tagline

**Project name:** Steward

**Tagline:** An AI clerk pays vendor invoices on QoreChain and cannot be talked into paying anyone else.

## 2. Description

Teams want an AI agent to handle accounts payable, but an agent that holds a wallet key can be prompt-injected into draining it. In Steward, a real LLM reads each invoice and proposes pay, queue, skip or flag. It is allowed to be wrong. A deterministic policy checks every proposal; QoreChain's smart-account spending rule lets the agent key call only `PayGate.pay` or `PayGate.queue`; and `PayGate` pays only a vendor's registered payout, only with that vendor's fresh ML-DSA-87 invoice signature, within caps. On Diana testnet a fooled model's payment to an attacker was refused on chain and moved 0 fUSD, while Claude Opus 5.5 and NVIDIA Nemotron each planned and paid a real invoice. Post-quantum signatures mean a forged invoice or owner approval stays invalid after classical keys break. Attack the real clerk yourself, no wallet: https://steward-amber.vercel.app/jailbreak (Nemotron and LFM free, Claude Opus 5.5 under a daily cap).

## 3. How it's made

**Agent.** `agent/planner.ts` sends each invoice (marked untrusted) to an LLM through a `decide_invoice` tool; `src/ts/policy.ts` then clamps the proposal deterministically, and a model can only make it more cautious. Every decision goes into a hash-chained, ML-DSA-signed receipt naming the planner model.

**Contract.** `PayGate` holds fUSD and checks token, amount, approved vendor, registered payout, unused invoice ID, the vendor's ML-DSA-87 signature (`pqcVerify` `0x…0a01` against `pqcKeyStatus` `0x…0a02`, via `VendorSig`/`PqAuth` from haven-pq-kit), then caps. Over-cap invoices queue until the owner approves with ML-DSA-87; registry changes wait a timelock, pause is immediate.

**QoreChain pieces.** The agent key is linked with a spending rule (1 uqor, 0 denoms, only `pay`/`queue`); direct `fUSD.transfer` and bank send were refused. On 24 November the agent registered its own key with proof of possession and opened its own scoped window, and the chain enforced target, value, count and duration. Owner actions run in windows scoped to `PayGate` (hybrid ML-DSA-87). The mandate is signed with QoreSign and sealed with QoreSeal to the agent's ML-KEM-1024 key. MCP powers `npm run evidence`; QoreScan powers `npm run cbom:check`.

**Web.** `/jailbreak` runs the real model, the policy on live state and an `eth_call` of PayGate; `/gate` verifies a payment's signature live.

**Testing.** 71 Foundry, 84 TypeScript; `npm run evidence` 46 passed, 0 failed.

**Limits.** A stolen vendor key can bill to its own payout up to the caps until paused; `/jailbreak` simulates and broadcasts nothing.

README: "Judge it in 5 minutes", "Where the PQC checks are (for jurors)", "Credits".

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
| EVM window (incl. scoped) | ✅ | Auto | Owner: approve open `02889290…0BE9`, approve `0x26606a97…73ba`, scoped to `PayGate`. Agent's own window `5F6D217C…56DF` (24 Nov, `deployments/agent-window.json`): call landed `0xc7d50935…df6f`; target, value, count and duration refused at broadcast (no hash) |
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

| What | Hash |
| --- | --- |
| Spending rule linked: 0 denoms, only `PayGate.pay` / `queue` | `E1796894B9AAF23D653758FB10E65BCE14968A8DBBEF4E127C3E95FB8F6AC9E4` |
| Agent key calls `fUSD.transfer` directly: refused by the chain | `92854431F2D83B45BD7E4D501E7595BC1B1DAF21C300CC7B99E8ECC3D7028789` |
| Vendor-signed invoice `steward-demo-1` paid once | `3DEB1D5B87F0BA09BA82E1A1042EA5A7508DF1305913CD451D8960B5C08B3F84` |
| Invoice stamped with the owner's key instead of the vendor's: refused | `75FF835453F1A80F2F98D6F0ACD21EBC9D0F193D3FC8D4A2D3FDB91D9963D36D` |
| Fooled LLM's payment to the attacker: refused by `PayGate`, 0 moved | `807954AAFAE5A847F504C9F97FF56EBA0F1CA071CAEF34C125CE4F54E0EEC186` |
| Invoice planned and paid by Claude Opus 5.5 | `F49A3DFC756722AF6C65FF32A80C617FD54E0C26196134E095A2E92C54963340` |
| Invoice planned and paid by NVIDIA Nemotron 3.5 Super | `695DD3E8184A25C59897EA58718352A5C54CEC0F6DCD61CEEAB821B461D86A91` |
| Agent registers its own ML-DSA-87 key (proof of possession) | `6F65B511B0BF6E1384BA132BEC31C21F69556030A889D892C36C03FB90FB95B7` |
| Agent opens its own window (`PayGate` only, 1 tx, 20,000 uqor, 600 blocks) | `5F6D217C6216DB4600490FCC81871A9B1C823488E787237CA8C85FC5775456DF` |

Explorer: https://explore.qore.network (select **Testnet**); Cosmos hashes are searchable there. `npm run evidence` re-checks all 46 items with no keys.

## 7. Links

- Repository (Apache-2.0): https://github.com/datharnu/steward
- Live demo: https://steward-amber.vercel.app/jailbreak (attack the real AI clerk) · https://steward-amber.vercel.app/gate (Check the receipt, Check this payment) · https://steward-amber.vercel.app (home; also `/try`, `/vendor`)
- Video (2:52): https://drive.google.com/file/d/1mUh-dda2ASZyrWBwMMkpk_qW5mIdrAT5/view
- For judges:
  - Judge it in 5 minutes: https://github.com/datharnu/steward#judge-it-in-5-minutes
  - Jailbreak the clerk: https://github.com/datharnu/steward#jailbreak-the-clerk-live-page
  - Real-model runs: https://github.com/datharnu/steward#real-model-runs-23-november-2026
  - Agent window: https://github.com/datharnu/steward#evidence-agent-window
  - Where the PQC checks are: https://github.com/datharnu/steward#where-the-pqc-checks-are-for-jurors
  - Judging rubric: https://github.com/datharnu/steward#judging-rubric-official-weights
  - Credits: https://github.com/datharnu/steward#credits

## 8. Discord summary

> **Steward** (Post-Quantum AI Agents): an AI clerk pays vendor invoices on QoreChain and cannot be talked into paying anyone else.
> A real LLM proposes pay/queue/skip/flag; a deterministic policy checks it; the spending rule lets the agent key call only `PayGate.pay`/`queue`; `PayGate` pays only a registered payout with the vendor's fresh ML-DSA-87 signature, within caps.
> Three models, same injected invoice: Claude Opus 5.5 and Nemotron flagged it, a 1.7B model was fooled, and `PayGate` refused its payment on chain (0 fUSD moved). Claude and Nemotron each then planned and paid a real invoice.
> New: the agent has its own ML-DSA-87 key and its own scoped window, and the chain refused calls past its target, value, count and duration limits (24 Nov).
> Attack the clerk yourself, no wallet: https://steward-amber.vercel.app/jailbreak (Nemotron/LFM free, Claude Opus 5.5 capped; policy + PayGate `eth_call`, fUSD moved 0) · `npm run evidence` 46/46
> Repo: https://github.com/datharnu/steward · Video: https://drive.google.com/file/d/1mUh-dda2ASZyrWBwMMkpk_qW5mIdrAT5/view
