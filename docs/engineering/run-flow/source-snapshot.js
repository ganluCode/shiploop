// Generated after source review. Do not edit hashes manually.
window.SHIPLOOP_RUN_SNAPSHOT = {
  "reviewedAt": "2026-11-16",
  "revision": "37499c08e1bf9dc8d8d78dac90e3fdf7d1bbb9fd",
  "dirty": true,
  "changedPaths": [
    "packages/cli/src/host/args.ts",
    "packages/core/src/adapters/composition.ts",
    "packages/core/src/adapters/dag-integration.ts",
    "packages/core/src/adapters/execution-preflight.ts",
    "packages/core/src/adapters/feature-closeout.ts",
    "packages/core/src/adapters/finalization.ts",
    "packages/core/src/adapters/fs/git-commit-driver.ts",
    "packages/core/src/adapters/process/command-process.ts",
    "packages/core/src/adapters/sqlite/auto-push.ts",
    "packages/core/src/adapters/sqlite/delivered-predecessor.ts",
    "packages/core/src/adapters/sqlite/feature-closeout-context.ts",
    "packages/core/src/adapters/sqlite/feature-closeout-stop.ts",
    "packages/core/src/adapters/sqlite/feature-closeout-store.ts",
    "packages/core/src/adapters/sqlite/feature-repair.ts",
    "packages/core/src/adapters/sqlite/task-claim-store.ts",
    "packages/core/src/adapters/sqlite/task-commit.ts",
    "packages/core/src/adapters/sqlite/work-startup-recovery.ts",
    "packages/core/src/adapters/sqlite/workspace-retention.ts",
    "packages/core/src/adapters/sqlite/workspace.ts",
    "packages/core/src/adapters/work-execution.ts",
    "packages/core/src/adapters/work-task-verification.ts",
    "packages/core/src/application/execution-input-prepare.ts",
    "packages/core/src/application/execution-preview.ts",
    "packages/core/src/application/execution-resume.ts",
    "packages/core/src/application/feature-closeout.ts",
    "packages/core/src/application/finalization-completion.ts",
    "packages/core/src/application/finalization-execution.ts",
    "packages/core/src/application/finalization-retry.ts",
    "packages/core/src/application/runtime-execution.ts",
    "packages/core/src/application/task-dag.ts",
    "packages/core/src/application/work-recovery-reconciliation.ts",
    "packages/core/src/application/work-recovery-resumption.ts",
    "packages/core/src/application/work-scheduler.ts",
    "packages/core/src/application/work-startup-recovery.ts",
    "packages/core/src/ports/execution-control-query.ts",
    "packages/core/src/ports/execution-resume.ts",
    "packages/core/src/ports/runtime-failure.ts",
    "packages/host/src/runtime/host-startup.ts"
  ],
  "files": {
    "cli": {
      "path": "packages/cli/src/host/args.ts",
      "line": 18,
      "sha256": "d131c8d2285df2169c3d598477cabf778de28d9a54666c091b8ef3ff8f5ab1d5"
    },
    "host": {
      "path": "packages/host/src/runtime/host-startup.ts",
      "line": 83,
      "sha256": "05e627ea977153926364e2fa8607ae2754de0998959620b9cbcf9bc5a16bdda2"
    },
    "preview": {
      "path": "packages/core/src/application/execution-preview.ts",
      "line": 93,
      "sha256": "5d151d1cf18424e8d537b33d929833e3e914a2508d89e748f414d50b3a5fdfc7"
    },
    "start": {
      "path": "packages/core/src/application/execution-start.ts",
      "line": 539,
      "sha256": "0295533d9ee749dfa62f6cadb67f2e0eaff9d94f953142c4028df6a74fe2681c"
    },
    "preflight": {
      "path": "packages/core/src/adapters/execution-preflight.ts",
      "line": 15,
      "sha256": "9364075d1e15822a46710e580222410e5d6601f35bcc33fc168d4790aafeea2f"
    },
    "scheduler": {
      "path": "packages/core/src/application/work-scheduler.ts",
      "line": 62,
      "sha256": "87313c75b215a68398da3990b210cd0fe3161429670a5f6dde3648ce7be3f39f"
    },
    "dispatch": {
      "path": "packages/core/src/adapters/work-execution.ts",
      "line": 86,
      "sha256": "9c39d4fd7fc8f0894f12e0d2a47617a746a717c4bee902ec6b70205b486e695d"
    },
    "dag": {
      "path": "packages/core/src/application/task-dag.ts",
      "line": 26,
      "sha256": "9e097bf73c07d76839976242eabd0968f1a5dc6a0ae0245485d704c32ed0939b"
    },
    "integration": {
      "path": "packages/core/src/adapters/dag-integration.ts",
      "line": 55,
      "sha256": "e175218475caed3dbbba84fc1825c7eb5bc1dd5ccd90763a7b64cb1eefde535a"
    },
    "integrationContext": {
      "path": "packages/core/src/adapters/sqlite/dag-integration-context.ts",
      "line": 20,
      "sha256": "6034e9ee6bea8b99891211feb95b0e2870a2facb771aaf27f255db97e0aacf78"
    },
    "input": {
      "path": "packages/core/src/application/execution-input-prepare.ts",
      "line": 106,
      "sha256": "b5aefca579b4ba2374e52ab2097e3128c75a7255aace9c4dd7990c5aaad2b76a"
    },
    "workspace": {
      "path": "packages/core/src/application/workspace-preparation.ts",
      "line": 9,
      "sha256": "c4898c9b4247cea1a8f4ba36e16dcca5e70cf6c23a1b415341debdded7c5bbf1"
    },
    "worktree": {
      "path": "packages/core/src/adapters/fs/feature-worktree-preparer.ts",
      "line": 13,
      "sha256": "19985f14bd5f01556f0d235f55d99e59b6fde99c0107d156d94f729a655a372d"
    },
    "runtime": {
      "path": "packages/core/src/application/runtime-execution.ts",
      "line": 54,
      "sha256": "caea63a33c4a9fec2ac501d6d60e187c3ef8c1e9f8b9cbfbea0b6da402506671"
    },
    "pi": {
      "path": "packages/host/src/runtime/production-pi.ts",
      "line": 26,
      "sha256": "1d5447cc6d67021effa508d79e6cc049d251f21caa239dec4ce2536646a71aff"
    },
    "runner": {
      "path": "packages/host/src/runtime/production-pi-runner.ts",
      "line": 26,
      "sha256": "ff49c403f220cfa29aacdeea6f583c104f75f9d49ba7c97d6e84abb40d018d6c"
    },
    "thinking": {
      "path": "packages/host/src/runtime/production-pi-thinking.ts",
      "line": 5,
      "sha256": "763f34cff886936d787a75df2b686ec924be32ff48b06d384ccce005f8973a4f"
    },
    "fallback": {
      "path": "packages/host/src/runtime/production-pi-fallback.ts",
      "line": 10,
      "sha256": "ecd70c21175507007929a41c45cbe0a13b391adce7524ecb63eb7135b85ef7f6"
    },
    "failure": {
      "path": "packages/core/src/ports/runtime-failure.ts",
      "line": 15,
      "sha256": "0fe4e83651d60f6afda290a3b28e89fe7d1b3bc653ed087854a7097694275ced"
    },
    "verification": {
      "path": "packages/core/src/adapters/work-task-verification.ts",
      "line": 26,
      "sha256": "2be120d58b48f139fde3c18ea0c072dc28e7f0f4ca1cdcc45240a93a70cdc070"
    },
    "verifier": {
      "path": "packages/core/src/application/node-task-verification.ts",
      "line": 28,
      "sha256": "27c3fd45bf7df603dea5c99ffcde25215bd6028fde0a3bdec7c17eb9b39fadb2"
    },
    "taskCommit": {
      "path": "packages/core/src/adapters/sqlite/task-commit.ts",
      "line": 29,
      "sha256": "455445392f0c167bbc44b27afbc7035b4afdd77c70c25857ffb1dfd48cb4a3c3"
    },
    "commit": {
      "path": "packages/core/src/application/controlled-git-commit.ts",
      "line": 29,
      "sha256": "000c873b0c862cfc9512260d7496859b40e0de8724a4ff33d4c849f9f95caa38"
    },
    "gitDriver": {
      "path": "packages/core/src/adapters/fs/git-commit-driver.ts",
      "line": 28,
      "sha256": "25c4c2a747d2e04808df0aa36046aea13ad87570c6d5a8124bb703b50d9a8ab5"
    },
    "push": {
      "path": "packages/core/src/adapters/sqlite/auto-push.ts",
      "line": 10,
      "sha256": "4e542cda4965c43f3f377966e01ecdd7cda0b98573f96ae09bf153362f177f60"
    },
    "closeout": {
      "path": "packages/core/src/application/feature-closeout.ts",
      "line": 6,
      "sha256": "dbf20003e39c7d2e87ceff7b0cfa840b57c78a4d1bcd18bad76b0c17b4fc1162"
    },
    "closeoutContext": {
      "path": "packages/core/src/adapters/sqlite/feature-closeout-context.ts",
      "line": 23,
      "sha256": "843d15723dbae4654d60d9c9e2915f37564c4aa0b9c9af09d06237a156c9bcd9"
    },
    "closeoutStop": {
      "path": "packages/core/src/adapters/sqlite/feature-closeout-stop.ts",
      "line": 19,
      "sha256": "1b1783d7d290dee7f732be180a70b208319ebafa034659c5c6406ff2f2c6e8cc"
    },
    "autoFix": {
      "path": "packages/core/src/application/feature-auto-fix-policy.ts",
      "line": 6,
      "sha256": "43b7f20f903e58529b3821356ddf5eeceae362ea8468891d93fd65eb71125bd4"
    },
    "featureRepair": {
      "path": "packages/core/src/adapters/sqlite/feature-repair.ts",
      "line": 24,
      "sha256": "8e67b435fc4a5b5c67868ebcd63d9b3270f0f61a758711e92a037d6fe5f409b8"
    },
    "finalization": {
      "path": "packages/core/src/adapters/finalization.ts",
      "line": 33,
      "sha256": "e4cd7f51850c91db867ff44984a7d75824a914836a7cb5b35ba88fb6da04b1f4"
    },
    "finalizationExec": {
      "path": "packages/core/src/application/finalization-execution.ts",
      "line": 53,
      "sha256": "6b21ed24d74c9303be9d214a38c4310470202f34dfd403a6adc331ea8766fef5"
    },
    "finalizationComplete": {
      "path": "packages/core/src/application/finalization-completion.ts",
      "line": 175,
      "sha256": "e9ebb52b29d323469562d8bfa4d8b7d49c929a0befe42dd0710df26135e51250"
    },
    "retryFinal": {
      "path": "packages/core/src/application/finalization-retry.ts",
      "line": 169,
      "sha256": "f4b88189d40635a3304802431579a80f98b588554c639633674ad8814b9277c9"
    },
    "retryReasons": {
      "path": "packages/core/src/ports/finalization-retry.ts",
      "line": 35,
      "sha256": "c56ef082e067451f912f5c567bd1d61ff4033dba5538107e8c906c049b0cedf3"
    },
    "resume": {
      "path": "packages/core/src/application/execution-resume.ts",
      "line": 252,
      "sha256": "7586d512359322c8ae63c587abb0b571a14ddbb22cdd540518fc1ebaa71fa979"
    },
    "resumeReasons": {
      "path": "packages/core/src/ports/execution-resume.ts",
      "line": 21,
      "sha256": "d67d9079afec25d78bd2d58c58c2f53e5d3a8736ee18fe643e8078c5f93cacb8"
    },
    "control": {
      "path": "packages/core/src/ports/execution-control-query.ts",
      "line": 921,
      "sha256": "a6ed140533d411d632df70b523c0d5115758da5e57c0037fc2d70d0045586cbe"
    },
    "stop": {
      "path": "packages/core/src/application/execution-stop-control.ts",
      "line": 30,
      "sha256": "e47f7d23c5bb9ea7c981a60e5bca7dd48620d33e4ed66ae2376cebf39ffff6b5"
    },
    "startup": {
      "path": "packages/core/src/application/work-startup-recovery.ts",
      "line": 7,
      "sha256": "7a088a85784b26c3e926e75cd93a629516a0f954facb1fd91e486a16019ce681"
    },
    "process": {
      "path": "packages/core/src/adapters/process/command-process.ts",
      "line": 30,
      "sha256": "ee6a7775f823e0350b8fc42d265049c5c0de96615f1fa106780f46f65366028e"
    },
    "retentionStore": {
      "path": "packages/core/src/adapters/sqlite/workspace-retention.ts",
      "line": 19,
      "sha256": "f1bc7ecb1cd0bca520c299b24d9df1c70515dbb89c9860263cead7c9376e83dc"
    },
    "workspaceStore": {
      "path": "packages/core/src/adapters/sqlite/workspace.ts",
      "line": 44,
      "sha256": "804c281eae4d5c349b53bd27ccf29cb88dc347ef048d38d0090597adf3bd0c76"
    },
    "batch": {
      "path": "packages/core/src/adapters/batch-delivery.ts",
      "line": 43,
      "sha256": "964957fd49712877a280fa4d67d00360c6c3e9fcab19924953888fd9b20592f6"
    },
    "batchFlow": {
      "path": "packages/core/src/application/batch-leaf-finalization.ts",
      "line": 8,
      "sha256": "e04f22e56f6672e129facea475dcb083bfe4269280e20c3956817b66936c2889"
    },
    "batchAuto": {
      "path": "packages/core/src/application/batch-finalization-runtime.ts",
      "line": 2,
      "sha256": "ffb2a2fe17188868da910a754c69a598c70d2be42942d874f8e87a16f347ad46"
    },
    "phaseApproval": {
      "path": "packages/core/src/application/phase-delivery-approval.ts",
      "line": 27,
      "sha256": "a4911c23ae95e107a2aaa92ea74ee5a267b0571ecc3118daa675be739c0a01a9"
    },
    "cleanupPolicy": {
      "path": "packages/core/src/application/workspace-cleanup-policy.ts",
      "line": 52,
      "sha256": "88b56fda3fc6a9241cedcc7c37aeceaabcb3b9b8e159f0d9fd5569428e884a81"
    },
    "cleanupRuntime": {
      "path": "packages/core/src/application/workspace-cleanup-runtime.ts",
      "line": 4,
      "sha256": "f5327026f2a8678e72765668c981504344c23cf4e47c55e3ec0c31962e0c9355"
    },
    "cleanupReasons": {
      "path": "packages/core/src/ports/workspace-cleanup.ts",
      "line": 23,
      "sha256": "90b2703bac38ec9dbe04c26cd7d23d815c4428c906dfb9356b0d7f4a0c352ef9"
    },
    "settings": {
      "path": "packages/core/src/application/effective-settings.ts",
      "line": 62,
      "sha256": "cd7be8ece26147fcf2443dbb01d9aca855bfd2afcc56b9c1d9631bd44ea7fa87"
    },
    "budget": {
      "path": "packages/core/src/ports/execution-budget.ts",
      "line": 38,
      "sha256": "8ca1135ace6feaac807218de7832ed959b87592e8408cc818e8033b0d9efdd72"
    },
    "time": {
      "path": "packages/core/src/ports/execution-time-limits.ts",
      "line": 27,
      "sha256": "f5f1d18d989d3f69bb3783942eed5243aa25b0121769f029051ddea228fbd421"
    },
    "composition": {
      "path": "packages/core/src/adapters/composition.ts",
      "line": 29,
      "sha256": "0fcb686a467f72f86968a5e3b32b03c8d10d61deb57fd60d38ef6fa68e921b6b"
    },
    "debug": {
      "path": "packages/core/src/adapters/fs/execution-debug.ts",
      "line": 27,
      "sha256": "3a28e463f371ba0ee1e45e5c39bce6d128fe0a4f17afb369a03b12e5895c4067"
    },
    "debugContext": {
      "path": "packages/core/src/application/execution-debug.ts",
      "line": 34,
      "sha256": "0dc903ffd9f6fd1c5262bf5eaf905296788a4ddd96ab89e22fa0a32be28f9170"
    },
    "debugCli": {
      "path": "packages/cli/src/debug.ts",
      "line": 9,
      "sha256": "d845c120bffd2abdc6bc36b386d56e8d5cc61ad87b00678d3740800a13407317"
    },
    "audit": {
      "path": "docs/testing/2026-11-11-feature-start-gates-audit.md",
      "line": 24,
      "sha256": "e30e8a79ab8b03d67cf456190e64e065dba07d16a878f9c71369f197aeddbe37"
    },
    "taskClaim": {
      "path": "packages/core/src/adapters/sqlite/task-claim-store.ts",
      "line": 28,
      "sha256": "2d8a2c52d63c0c2b02c9fb2281e1b2772d519b21d8a20f5db6a285046f93a7ee"
    },
    "startupStore": {
      "path": "packages/core/src/adapters/sqlite/work-startup-recovery.ts",
      "line": 32,
      "sha256": "f83778bcf87332ef5bc63cb3ac8aad414c6a7473eccdd379ca37a4ff08d17d9c"
    },
    "recoveryResumption": {
      "path": "packages/core/src/application/work-recovery-resumption.ts",
      "line": 21,
      "sha256": "492b43eb85cf88cc7752c81ddb705a594a378a2a16d63e3c2cbb79e13ef849e3"
    },
    "recoveryReconciliation": {
      "path": "packages/core/src/application/work-recovery-reconciliation.ts",
      "line": 31,
      "sha256": "c73b986f01b7b19d03d81f32d6677b34fcedef71f4495bcf6e85a85fafeff3e3"
    },
    "taskPushRecovery": {
      "path": "packages/core/src/adapters/task-push-recovery.ts",
      "line": 27,
      "sha256": "88a00d1aa98100b88b971bccce51258fbf7c563f44a44698101450f3b7324aa8"
    },
    "pendingTaskPush": {
      "path": "packages/core/src/adapters/sqlite/pending-task-push.ts",
      "line": 4,
      "sha256": "383eecb16e1e54dad041aa510a497563af573c1b46254692eceef3f908dfb390"
    },
    "taskModel": {
      "path": "packages/core/src/application/task-runtime-strategy.ts",
      "line": 6,
      "sha256": "8f49638320c184c9634be0950cfc5aa4a8b0150eb18b41ae3a27cd865dfe8e5a"
    },
    "retainedTarget": {
      "path": "packages/core/src/adapters/sqlite/retained-integration-target.ts",
      "line": 8,
      "sha256": "c3ed42a4feda9486c964a4b19d187ee303d699bfba6e071485630584dad77aa5"
    },
    "taskEvidence": {
      "path": "packages/core/src/adapters/sqlite/task-evidence-runs.ts",
      "line": 6,
      "sha256": "36e25a142a3e0975183652f1fa15fbc8576c112ff7990be80f6b94deaa1cbb2b"
    },
    "closeoutStore": {
      "path": "packages/core/src/adapters/sqlite/feature-closeout-store.ts",
      "line": 8,
      "sha256": "12c06210748fb8dbf72cef55eb6f859cd84712e2852d5cc40396fa9ec5ecb4c6"
    },
    "predecessor": {
      "path": "packages/core/src/adapters/sqlite/delivered-predecessor.ts",
      "line": 14,
      "sha256": "afc38303877ef251b3a145a8fdbccd50396f7c69aa9e857fbe67e3224878172e"
    },
    "closeoutAssembly": {
      "path": "packages/core/src/adapters/feature-closeout.ts",
      "line": 36,
      "sha256": "ce08dfd826e45b9904c1e5f7e44bd4dcbd81d43f2df861a7358d7069fc400473"
    },
    "closeoutRecovery": {
      "path": "packages/core/src/adapters/finalization-dispatch-recovery.ts",
      "line": 19,
      "sha256": "872bdedfef22a50f37fb2b49db9b6417ab4df2ba41ba73e16560f3485d59968d"
    }
  }
};
