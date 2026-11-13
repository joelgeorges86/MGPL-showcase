# Gate ownership reconciliation

Baseline: 9ace1dbf087ac852ce73bcea235dd550e5380f67.

The PowerShell/Bash local helpers intentionally omit browser execution. scripts/check-gate-runner-consistency.js rejects it in both helpers and gates/run-all.sh; scripts/mgpl-gate-guard.js lists the reduced local checks. package.json selects PowerShell for npm run gates. PR/deploy workflows separately define four serial-worker Playwright shards and PR required result/detection. Therefore AGENTS.md gate-5 prose and .clinerules/04 were stale mirrors. This PR changes those policy descriptions only, not any runtime check or skip eligibility.

Until this amendment activates, local execution in this transition also runs the base revision serial browser requirement as compatibility evidence; that extra observation is not a new permanent local gate. Hosted status is reported separately and never replaced.

## Immutable implementation hashes

- `package.json`: `e13196c830ec801c7f79d5e9c0c9041932109afa3504dad4f814a40b48222895`
- `.agents/skills/mgpl-gate-runner/SKILL.md`: `be1fda28082d85b351bd0999ec43d0b50bce7d7661889411dd6a2736e888f612`
- `.agents/skills/mgpl-gate-runner/scripts/run-gates.ps1`: `679b65bee90b83e6b96b528e1a24cf9ae55e25d6ec4c43ba9909606181161755`
- `.agents/skills/mgpl-gate-runner/scripts/run-gates.sh`: `fd8bd78ba959043047639d5a4c40d66ebeb231bfbecf17f41c374b9a2c881f15`
- `scripts/check-gate-runner-consistency.js`: `2ae6fabb6cf9c6b32140e70f345612efeac2c6a524df89c7f6fecad88eddb875`
- `scripts/mgpl-gate-guard.js`: `cd481a44a7935e9388a752e0d27438a55c0ddf85670af63ad16a512555c5ec98`
- `gates/run-all.sh`: `474dbc1ae49935c47baecd68f5743e47a308ce3155acb4d57fc0700c725cdb38`
- `.github/workflows/pull-request-validation.yml`: `18c4342a3fcb62418ec1710bcf7951a561c1c3d9714e9943a2755ae667a84805`
- `.github/workflows/deploy-preprod.yml`: `64c6c131d7fc6903a6e4a23030dee48078b8e865289355ca2f69c6f142d09c60`
