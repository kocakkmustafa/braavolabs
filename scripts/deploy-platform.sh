#!/usr/bin/env bash
set -Eeuo pipefail
IFS=$'\n\t'
readonly EXIT_INPUT=64 EXIT_HOST=65 EXIT_REMOTE=66 EXIT_IMAGE=67 EXIT_MIGRATION=68
readonly EXIT_CUTOVER=69 EXIT_HEALTH_ROLLED_BACK=70 EXIT_ROLLBACK=71
readonly EXIT_JOURNAL=72 EXIT_BACKUP=73 EXIT_LOCK=75
readonly COMPOSE_PROJECT='env'
readonly COMPOSE_NETWORK='env_default'
readonly REVIEWED_PLAN_PREVIOUS_RELEASE='fd2b3c3ad7795f20a1cf93d3506c72cbf3a5424b'
readonly REVIEWED_PLAN_ENUM_PATH='packages/db/prisma/migrations/20260820000000_subscription_plan_enum_values/migration.sql'
readonly REVIEWED_PLAN_ENUM_SHA256='c2f18d9a7fa37b1e7398d9b212275c227279c448102e2e55f7d41aa2ea943280'
readonly REVIEWED_PLAN_PROJECTION_PATH='packages/db/prisma/migrations/20260821_subscription_only_plans/migration.sql'
readonly REVIEWED_PLAN_PROJECTION_SHA256='b9f35a25baf868e93c1fb44dc83e2e826c1a6eeafdd9ffded859a791af2326de'
readonly REVIEWED_IAP_DELIVERY_PATH='packages/db/prisma/migrations/20260825233000_iap_delivery_dlq/migration.sql'
readonly REVIEWED_IAP_DELIVERY_SHA256='c7aca6cbe9ffecb0bf7b9dae02412318ad4086860cdb0d3cf2d727526078f57b'
readonly REVIEWED_GOOGLE_ALIAS_PATH='packages/db/prisma/migrations/20260828_google_purchase_alias_ownership/migration.sql'
readonly REVIEWED_GOOGLE_ALIAS_SHA256='a12c727a77bc30a70b86048ac959c986d031e4e20530eb0f09ae10b3306d44ee'
readonly REVIEWED_PLAN_MIGRATION_TREE_SHA256='666ee6e523d92276eea4d48a1c1976863e6faddba700d26ecc04d723d4c39ea9'
readonly REVIEWED_LINEAGE_PREVIOUS_RELEASE='f92626f77bd2e94ece64de29031a2b481b881119'
readonly REVIEWED_LINEAGE_PATH='packages/db/prisma/migrations/20261003000000_google_verified_lineage/migration.sql'
readonly REVIEWED_LINEAGE_SHA256='8410ea3d5e951574813cbd366b0f6940105542a90d642280f355dc56e3a63b7d'
readonly REVIEWED_LINEAGE_MIGRATION_TREE_SHA256='95a0f0191b3d370afff5c20a7f0cc33124f858e8b2eae9ecabf5823b15c2b02a'
# F02 push ownership + notification locale + erasure tombstones + device-name
# erasure (data-only, irreversible; owner decision 2026-10-27), reviewed against
# the 87290e0 production release (forward-compatible: the 87290e0 API stays
# healthy on the resulting schema).
readonly REVIEWED_F02_PREVIOUS_RELEASE='87290e0c743b94293b2f23be4f7fda0b84cc780d'
readonly REVIEWED_F02_LOCALE_PATH='packages/db/prisma/migrations/20261020000000_device_notification_locale/migration.sql'
readonly REVIEWED_F02_LOCALE_SHA256='5427f3f1dab3b028ca546488d516cebb0f187215f318e0025ced6f71c7c11294'
readonly REVIEWED_F02_PUSH_PATH='packages/db/prisma/migrations/20261021000000_push_session_ownership/migration.sql'
readonly REVIEWED_F02_PUSH_SHA256='b4039dd0bb2c8a4afb14845e4a77b56f4ea9c71bbc88d050a479d9d02b55b9d8'
readonly REVIEWED_F02_TOMBSTONE_PATH='packages/db/prisma/migrations/20261022000000_erasure_tombstones/migration.sql'
readonly REVIEWED_F02_TOMBSTONE_SHA256='3c9af7e65644ce2ea1c403718a1892cd4482927716861a21e34bfdedc581e2d8'
readonly REVIEWED_F02_DEVICE_NAME_PATH='packages/db/prisma/migrations/20261027000000_device_name_erasure/migration.sql'
readonly REVIEWED_F02_DEVICE_NAME_SHA256='34ce4611409caba5317fa3637f135efae14555ac46400bb92efbfb6b0e665b17'
readonly REVIEWED_F02_MIGRATION_TREE_SHA256='079a5f93b2807976518450549588df08e50ea3d807d64633ba6ea14274dadc01'
# Job lifecycle + approval exact-action (additive only; owner deploy decision
# 2026-11-13, flags off). The previous release is deliberately NOT pinned: the
# live previous-good is only known on the server. Safety comes from the delta
# being exactly these two files and the candidate migration tree being exactly
# the reviewed 55-file tree (an older live release yields extra delta files and
# is rejected). Only the 40-hex shape of the previous release is validated.
readonly REVIEWED_JOBUX_LIFECYCLE_PATH='packages/db/prisma/migrations/20261108000000_job_lifecycle/migration.sql'
readonly REVIEWED_JOBUX_LIFECYCLE_SHA256='b5b8697847763d9a7859c7a80d1dd6040d6c866b68c1852f1964a18c75ce0c84'
readonly REVIEWED_JOBUX_APPROVAL_PATH='packages/db/prisma/migrations/20261108010000_approval_exact_action/migration.sql'
readonly REVIEWED_JOBUX_APPROVAL_SHA256='ae6a932a2687a86ff3790aad9935d8a82ace08d8842754fcce996764342122f3'
readonly REVIEWED_JOBUX_MIGRATION_TREE_SHA256='7120cc9cf47909a344e945592f5bf4618862c00cd36cd76c0823092c454df1f6'
# Connector scope/audience/revoke (SEC-BRA-03; BRA-DEPLOY-02). Prisma quotes its
# identifiers, which the generic nullable-ADD rule does not accept; the generic rule
# stays strict. The previous release is deliberately NOT pinned (same reasoning as
# job-ux): safety is the exact one-file delta plus the exact reviewed 56-file
# candidate migration tree (an older live release yields extra delta files).
readonly REVIEWED_CONNECTOR_PATH='packages/db/prisma/migrations/20261114000000_connector_scope_audience/migration.sql'
readonly REVIEWED_CONNECTOR_SHA256='4297ebc1909c051217b90f62ebe501be57aae253115638fc47c79ea1c76215f4'
readonly REVIEWED_CONNECTOR_MIGRATION_TREE_SHA256='b875ef099ceb6b2eb2e5c1b247b6a9ca044a21614c723161f4efb5b3a6b877e7'
# v0.2.3 package: the ten migrations between the live v0.2.1 (ca36025) and the
# candidate (92473e8): connector scope + model modes + bench status + company
# members/owner backfill + run owner/delivery + job chat + sandbox-escape
# approval + tenant repositories + skill registry. Additive except the data
# backfill and the irreversible ApprovalType enum value; founder-approved
# 2026-11-20 (review: MIGRATION-INCELEME 2026-11-18). Admitted only as exactly
# these ten files (A, path-sorted, pinned sha256) against the pinned live release
# and the exact reviewed 65-file candidate migration tree. Any change needs a new review.
readonly REVIEWED_V023_PREVIOUS_RELEASE='ca360258931bec08da72c6f5beab39a2f1f57678'
readonly REVIEWED_V023_CONNECTOR_PATH='packages/db/prisma/migrations/20261114000000_connector_scope_audience/migration.sql'
readonly REVIEWED_V023_CONNECTOR_SHA256='4297ebc1909c051217b90f62ebe501be57aae253115638fc47c79ea1c76215f4'
readonly REVIEWED_V023_MODEL_MODES_PATH='packages/db/prisma/migrations/20261116000000_model_modes/migration.sql'
readonly REVIEWED_V023_MODEL_MODES_SHA256='ba53e0c09511e7fc4566c0442e34d90d49d1ea615ce29c3ba038a248fcb0d839'
readonly REVIEWED_V023_BENCH_STATUS_PATH='packages/db/prisma/migrations/20261116100000_bench_run_status/migration.sql'
readonly REVIEWED_V023_BENCH_STATUS_SHA256='c01f54613985db4ca84218ab5db00a14bae3cb73e93f157f05bee24ac61899a7'
readonly REVIEWED_V023_COMPANY_MEMBERS_PATH='packages/db/prisma/migrations/20261116200000_company_members/migration.sql'
readonly REVIEWED_V023_COMPANY_MEMBERS_SHA256='0fe9f81de76a8b5ece0e419ae86624f7425ea1bec88a243ba32bd6b8e41d8451'
readonly REVIEWED_V023_RUN_OWNER_PATH='packages/db/prisma/migrations/20261116300000_run_owner_delivery/migration.sql'
readonly REVIEWED_V023_RUN_OWNER_SHA256='402c3837f4ed3d6bd7b55acec3770ce59e50c75bb3ab9244cdee7bf5a3aaa5a4'
readonly REVIEWED_V023_OWNER_BACKFILL_PATH='packages/db/prisma/migrations/20261116400000_company_owner_backfill/migration.sql'
readonly REVIEWED_V023_OWNER_BACKFILL_SHA256='63c757d2d14bb50983677ffb101eda5e24142c11ad49b74a73cac637b748d6db'
readonly REVIEWED_V023_JOB_CHAT_PATH='packages/db/prisma/migrations/20261117100000_job_chat_messages/migration.sql'
readonly REVIEWED_V023_JOB_CHAT_SHA256='224cf0fad75a28b9e98973ec2e511aea221f25eaefb5285955f4ea23f711990d'
readonly REVIEWED_V023_SANDBOX_ESCAPE_PATH='packages/db/prisma/migrations/20261118100000_sandbox_escape_approval/migration.sql'
readonly REVIEWED_V023_SANDBOX_ESCAPE_SHA256='562c582718115f37fc74ee4d1582b8c5d492287f4238df0cd723ff4b56650554'
readonly REVIEWED_V023_TENANT_REPOS_PATH='packages/db/prisma/migrations/20261118200000_tenant_repositories/migration.sql'
readonly REVIEWED_V023_TENANT_REPOS_SHA256='4145fa65e39c02954a9e88d463cbfa8e35a3311c1751ac76440806cc563afd12'
readonly REVIEWED_V023_SKILL_REGISTRY_PATH='packages/db/prisma/migrations/20261118300000_skill_registry/migration.sql'
readonly REVIEWED_V023_SKILL_REGISTRY_SHA256='f7d435c27d89a1bd41da8b889ca2305e58a01fb1ca8c15bf0ff06cab67f94cf2'
readonly REVIEWED_V023_MIGRATION_TREE_SHA256='a5f250afa342bf153deeaf965010a8d410b52ee6910a631d7d7ba3a591dadf21'
# Tenants delete policy (BRA-359). RLS statements (ENABLE ROW LEVEL SECURITY, CREATE POLICY) are never
# admitted by the generic rule below, which stays strict. This one file is admitted only as exactly itself
# (a single Add, pinned sha256), against the pinned live release v0.2.11 and the exact reviewed 69-file
# candidate migration tree. Any other delta, release or byte yields exit 68. Any change needs a new review.
readonly REVIEWED_TENANTS_POLICY_PREVIOUS_RELEASE='2f79a920eff70eef74f43bf5cf3592e4e4234ad8'
readonly REVIEWED_TENANTS_POLICY_PATH='packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql'
readonly REVIEWED_TENANTS_POLICY_SHA256='8ead94593df5ce8990a599b808de4b1c806a752eda735ae6955771d96213e114'
readonly REVIEWED_TENANTS_POLICY_MIGRATION_TREE_SHA256='6a936503517506f4b0cc14330874cb33aaf163a3d81138a9645e3eb6a30c3d94'
# Package after the live v0.2.11 (2f79a92): the 70 migrations between it and the reviewed
# candidate, one line per migration with its content hash, in path order. The generic rule
# refuses most of them (RLS, triggers, functions, constraints) and stays strict; the tenants
# policy entry above admits its file only alone. The package is admitted only as exactly these
# files (all Adds) against that release and the exact reviewed 137-file migration tree.
# Rehearsed on a database with the v0.2.11 schema. Any change needs a new review.
readonly REVIEWED_V0212_PREVIOUS_RELEASE='2f79a920eff70eef74f43bf5cf3592e4e4234ad8'
readonly REVIEWED_V0212_MANIFEST='8ead94593df5ce8990a599b808de4b1c806a752eda735ae6955771d96213e114  packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql
9d6f75a97f407f9219cd0fc718af158b6b4f5686230170a4c104b0d6dcdc72bf  packages/db/prisma/migrations/20261217120000_device_credentials/migration.sql
ae83b2e662c0923af0f884096055b67af33180c17bcf0b1f57d69fe58cbe88af  packages/db/prisma/migrations/20261217150000_pairing_authority/migration.sql
026598057baaf7cc09a5b789f9c1411a00ab2435d9dac0f94154e4d0be20f379  packages/db/prisma/migrations/20261217165000_spend_holds/migration.sql
e346b8fa0ea47ca44a242ac596c5d11ffb0b044232697d04bf848fc559784190  packages/db/prisma/migrations/20261218000000_run_loop_receipts/migration.sql
f29520330af78cbf678fb54bcef93f6583ffc03d8df8d9ae980736e2be78d297  packages/db/prisma/migrations/20261218010000_approval_deadline/migration.sql
33d78e95bc32c1fce902189f38218f4a3274de9bc7b5714be2a0bff815464a9b  packages/db/prisma/migrations/20261218020000_artifact_reviews/migration.sql
30f66d6f316ec9dcc0b1307e7abfe627ae4c939e486ad55c65e7cc49a0e597f6  packages/db/prisma/migrations/20261218034000_memory_edit/migration.sql
3dc0798c2375ce91c669c43bc7f85609ad6f2c040b98e73b3c95f39cce6e3840  packages/db/prisma/migrations/20261218034200_validate_edit/migration.sql
4347d4e6f9b87c80836c5dc1c90b8bce83d7b9366fb5f8e374f654aca47e5b02  packages/db/prisma/migrations/20261218053000_mcp_bindings/migration.sql
c3a26864dcfbe4ae46043f2b09f2dd9e58aa22834f962dd088bff578c7c97db9  packages/db/prisma/migrations/20261218062000_mcp_run_actor/migration.sql
56c81ebd396fbce85f1ac4f5b7025020ec7c3bb2f86dfbb843e23091f1b70ff5  packages/db/prisma/migrations/20261218071000_template_receipt_counts/migration.sql
352b83f5f0598df5ab8847032076edd58ed4cd43a53725836964d0436896ec45  packages/db/prisma/migrations/20261218091000_schedule_policy/migration.sql
27063e4339eb6a96f24d657ed2689988cb15085f5e59ebbca4bbff5587d30506  packages/db/prisma/migrations/20261218120000_work_sessions/migration.sql
896befea257b95f1f37864f83b3035c2705410b728ea75c2b5916c264fed7061  packages/db/prisma/migrations/20261218130000_pairing_executor/migration.sql
336c20206b964d371d5dd1b0286e34dd7b9e4d7a2c9b23c8fa4124ca8ee3d685  packages/db/prisma/migrations/20261218142000_paired_delivery/migration.sql
bacf70b89ba73c641ad67beacd98d7b4115ee51260fd064b8145753fcaf4f298  packages/db/prisma/migrations/20261218160000_paired_review/migration.sql
b216ce4087b88b6df8ce94bd4cc2771f2781ce56988f185c1b98356227001d33  packages/db/prisma/migrations/20261218163000_pref_desktop/migration.sql
6296dacb3432ca30ccf70b04a79d793991c3fe27015986120003b0b196eecfb8  packages/db/prisma/migrations/20261218195000_run_tool_completions/migration.sql
1905952a5733a094324e4cdfebada8005e1032a76eadf5bb9421eea875c47406  packages/db/prisma/migrations/20261218221500_chat_revision/migration.sql
42b3c13f926433c38b5d7000ba8097b94ee17b689fa3612d603f1e69d8400ec0  packages/db/prisma/migrations/20261219071000_connector_profiles/migration.sql
c69a09fcd24b154926d83461b1b70cb05fbf467cb0cea01c08f0f179985c2138  packages/db/prisma/migrations/20261219071100_connector_profiles_index/migration.sql
ffda582a6d187b4ccd76b4bff1215b18e7a8ea2578c6460c8187255b4222b987  packages/db/prisma/migrations/20261219071200_connector_profiles_switch/migration.sql
8adf7ef6a0498f10bce9ecf645a0da783e8c4cb31faf3ee6d9258cfc42ae00bc  packages/db/prisma/migrations/20261219115000_paired_decision_audit/migration.sql
6452ff43161184572081de4e321358d9db8e6bd91f4450ccf19ce966c5af10ff  packages/db/prisma/migrations/20261219123500_paired_audit_receipts/migration.sql
97d72d55268d83342541808d4017c0bd5e8b74b2fa98795df90b1b74d12907a5  packages/db/prisma/migrations/20261219153000_task_effects/migration.sql
a9975917c3cd62b2159fa95a16edcc01361e5d81d48db8de8ffc7c9637d7b84a  packages/db/prisma/migrations/20261219160000_slack_installations/migration.sql
6b0c63b4fc010cfecaabaca1a16c506c145ada53383ef283786b4856e896bc4c  packages/db/prisma/migrations/20261219171000_execution_assignments/migration.sql
899f363c3e3bf73e8af5946a9cc2c7a9e58f89e01475db15e18f22517f97f038  packages/db/prisma/migrations/20261219173000_mcp_issuer/migration.sql
869091fd0f6cace637f551c7840f3729cbdfd20cccaa7a96b0e72ad35caa6d9e  packages/db/prisma/migrations/20261219180600_paired_daily_chain/migration.sql
6c65b43fd0e343baf36654deebf6814464dd6d18bb091ad1460d4b5d8684f44e  packages/db/prisma/migrations/20261219180800_computer_spend/migration.sql
dfedf011ed6bcdf24f64273d0481146ade5e63a0c08c14ecd5f463f1ee1ba382  packages/db/prisma/migrations/20261219191300_scoped_permissions/migration.sql
dec1bd8175d9c984746e66c62ed28b417c42244c12b7f40f5cc8b43ed6aa9177  packages/db/prisma/migrations/20261219191459_member_provider_index/migration.sql
fa55fb4d62830fa3068a8c3ef1d4784be2dd34a5e56eb94adcb64d0dbc3ab485  packages/db/prisma/migrations/20261219191500_member_provider_keys/migration.sql
bc4e9bdb64ced8109c945a044b64b2e210c1d7215c247e65e479f86182064a2c  packages/db/prisma/migrations/20261219192000_ordered_step_reviews/migration.sql
018016adc3403b18e386e1a58ef2f8bbbde707881d6ea1930c759c91b9de5bca  packages/db/prisma/migrations/20261219204000_job_alerts/migration.sql
8d07b789513c6930ed96347026571add8c9ba9966bba1074c42c78121522afab  packages/db/prisma/migrations/20261219231000_mcp_preferences/migration.sql
01b2e8d00cd6e0d3ff08c52f9d654b70b26e10ceec5245d383796d0da9a5405a  packages/db/prisma/migrations/20261219231300_team_defaults/migration.sql
ed1dfc9a5b1f3de3fa8ecbe045b7cfbf52db982d940d5ea0575a9dcaba826b07  packages/db/prisma/migrations/20261220120000_mcp_binding_provenance/migration.sql
dadf468a417eef479fde7d63c0db2b0d048b74dd6777313093b63e39da2a953a  packages/db/prisma/migrations/20261220120100_validate_mcp_provenance/migration.sql
e26119e76d1aacaa2c99766d74b09131b114f1250f0a50020d9e13eb38afb5c3  packages/db/prisma/migrations/20261220133000_executor_contract/migration.sql
0d3989347d0c5bc5acb8563e6cf66f940f77fb66ac4416c4afb467a21bbafb01  packages/db/prisma/migrations/20261220155500_paired_stop_audit/migration.sql
8593810681e50382f55f7289d1b1a59aba1e0e92164776d730ce44ab7851b5e4  packages/db/prisma/migrations/20261220174000_ony06_durable_permissions/migration.sql
4b9920b6f5f61e2bc60184b44c7060cf9b9ff88a68bc939020339ac9858ed392  packages/db/prisma/migrations/20261221000000_agent_budget/migration.sql
d3c87cbe2eb3d889bd199a7a65f2a003fc0c87bb8774cedb519c0a590c313a47  packages/db/prisma/migrations/20261221000100_budget_alert_deliveries/migration.sql
e3939ff5156ef2061061c888ff7e0d26614724ce31770d6e067e73f584035569  packages/db/prisma/migrations/20261221000200_external_config_version/migration.sql
a9ff9c979edf7c26b06818f70254bb79bdc0a5161330ae84e4aab37f5cd40342  packages/db/prisma/migrations/20261221000300_usage_reports/migration.sql
c5cfb85a237db09ad8bd861bbfd2210c68f6aa003ec15f06001c7493698486f5  packages/db/prisma/migrations/20261221000400_conversation_calls/migration.sql
dc2b8a8215da8234a92d0010837ece683b7938392d5fdf4310a7ecef8c8bcaa7  packages/db/prisma/migrations/20261221000500_telegram_job_authority/migration.sql
e9394a232feb9db1d70eadff7e9b6ed1c6906a645422c65fc60f8f3fd621b40d  packages/db/prisma/migrations/20261221000600_ordered_review_signer/migration.sql
ae5c91f434a35ae247569906ec04d81f14cc3ce12617d2ce691b0433fd08a6e1  packages/db/prisma/migrations/20261221000700_execution_grant_consume/migration.sql
b70342d6da649bc9e31acdc5fd40f92aacc4ce1d75535984e7247874c308d997  packages/db/prisma/migrations/20261221000800_execution_assignments_live_computer/migration.sql
09e05cb526b00ae6241e5e0696e349e1544704c28b5e8813a3d84ef7238ea161  packages/db/prisma/migrations/20261221100000_coding_completion_receipts/migration.sql
9e94c521802cb224468b67fb0171bcffc05ae18471a815f5b8b5ac9f3f7ad8c4  packages/db/prisma/migrations/20261221100100_external_health_columns/migration.sql
05394b7b144531f48651cc804592f5c89bb74cc6becbe4a9d4d030521c1f7959  packages/db/prisma/migrations/20261221100200_external_runs_status_finished/migration.sql
06346db48c237af31a092ed4c0264b23f848422253b591ba6ac56f89d2f7aa2f  packages/db/prisma/migrations/20261221100300_watch_decisions/migration.sql
0672c2eb4433e2da0e8dbd28ef489fafe345b15f071b0744c3ec1ae641eb1b84  packages/db/prisma/migrations/20261221200000_skill_install_approvals/migration.sql
48164acdc37aa0ffaf8c458cccd5f1b000b5576e95d92336e055b4049b05d6bf  packages/db/prisma/migrations/20261221200100_usage_reports_tenant_received_at_idx/migration.sql
90c8de17fede69c5d302cfa2d43e52f92af612fc31e7fe1302df8d534779a64b  packages/db/prisma/migrations/20261222100000_paired_decision_channel/migration.sql
fd28f815cbe2fb1645b075c06802fa4f8d7979ef4f25c4afc80e8ff3630607f3  packages/db/prisma/migrations/20261222100100_permission_revoke_epochs/migration.sql
54fe6740be42a5f797e6d114930727b414b7351c753894fa9ad071a430ba4710  packages/db/prisma/migrations/20261222100200_paired_host_end/migration.sql
41bc82c161b473afddd6070cf28099f83d5ee586cce282aef494ed5db4774128  packages/db/prisma/migrations/20261222100300_external_control_decision/migration.sql
bdfe335560854cd69721cdda9169e1d764d18dfc49b99022f14e1a9d24c0af5e  packages/db/prisma/migrations/20261222100400_telegram_system_lookup/migration.sql
f9c36f04e883f48343242eb6782de2aa8453e91069efac3a9e4a7519a81485f7  packages/db/prisma/migrations/20261222100500_tenant_egress_rules/migration.sql
5ed754d4d9a0bdd116d5c8a78e374fd11723c6b7c968b32872191a21f8cc2472  packages/db/prisma/migrations/20261222110000_webhook_credentials/migration.sql
a2abe19b087a6791c29e1d55323af7ca3ddb408184e3639189663b8ed3a1f8fd  packages/db/prisma/migrations/20261222110100_spend_session_holds/migration.sql
46a60776a646c151a8bca8e378cebec85a945287038eb0fd7545c0ec68937861  packages/db/prisma/migrations/20261222110200_tenant_connector_spend/migration.sql
0ec97fa8df0c2e24b156e1c53b2da7b5912b0d73f2987bb585f15afb2ee0e3b4  packages/db/prisma/migrations/20261222110300_usage_reports_call_prefix_idx/migration.sql
06ed3a4d5da82048d678a3c8571d11cd9f2f8b17a85c247131433e0eb9d6687c  packages/db/prisma/migrations/20261222110400_activity_log_usage_report_prefix_idx/migration.sql
83a2068b828a35be04fae136c0f42d393672674cd82f3c91b0fb62d54e94d616  packages/db/prisma/migrations/20261222110500_activity_log_deploy_health_idx/migration.sql'
readonly REVIEWED_V0212_MIGRATION_TREE_SHA256='4915573d105f8270e6c4c99280fbd239333374d1dbb12dc8821be625b8ced113'
# Package after the live v0.2.13 (ad1952c): the 70 migrations between it and the reviewed candidate,
# admitted the same way, against that release and the exact reviewed 207-file migration tree, and only
# into a database that stands at that release (reviewed_package_database). Rehearsed on a database with
# the v0.2.13 schema and made-up rows. A later migration makes this entry stale: the deploy then stops
# with 68 until list and tree hash are computed anew and reviewed (docs/runbooks/deploy-rollback.md, 5a).
readonly REVIEWED_AFTER_V0213_PREVIOUS_RELEASE='ad1952cbcf43c782402ed5fa9409a2fb3406cf8f'
readonly REVIEWED_AFTER_V0213_MANIFEST='1ba4a85dc3f2b59a9aeafad23ec0f2ce99a1c9ee3045cc85a42f268ccf6fab64  packages/db/prisma/migrations/20261223000000_artifact_drafts/migration.sql
ace46dc0c8d3cb2378f5fe158e2a54d013d28641b17d38c5db4405d116709fcf  packages/db/prisma/migrations/20261223000100_external_run_workflow_id/migration.sql
7225334367fcd244a184adc93048d7537a741423c4129d9b001b62790d57a5d3  packages/db/prisma/migrations/20261223000200_external_run_workflow_id_validate/migration.sql
071757bcf19048aa63bb631ef55f2bd7faa1c463e927c8963c7a50c7da2b9cec  packages/db/prisma/migrations/20261223000300_run_consent_payer_target/migration.sql
8694ff85f00cf22777ad2b158063ea080b8530133cd8bf6f4b76ee6894676e85  packages/db/prisma/migrations/20261223000400_run_consent_payer_validate/migration.sql
647c8c3f513d10b3b49984205d4b8faa043300bb511fd2da7af587b01d34db03  packages/db/prisma/migrations/20261223000500_executor_credential_name_app/migration.sql
1fb292a5ec4da5725e1185c777ae49a88ff3fd248c626902d7d8689ed0cc8c8f  packages/db/prisma/migrations/20261223000600_executor_credential_name_app_validate/migration.sql
17cefb37032bcf0a88fec33a74f6b8eb7765fa6182c4980a7355c3aee9c0a162  packages/db/prisma/migrations/20261223000700_assignment_target_guard/migration.sql
db3d55fe9fceaf15e9464d5e58beb5ce5b754ef879bae489725419eb951b5a92  packages/db/prisma/migrations/20261223000800_caller_model_grants/migration.sql
4facc823c8caf92b63c45878a18587cb8da96d8ce1caa7b1b03e764304131dae  packages/db/prisma/migrations/20261223000900_run_cost_consents/migration.sql
dd186ba7f175b6978a10e5c827de65351832004a2e3d27728291906558a07cac  packages/db/prisma/migrations/20261223001000_run_model_costs/migration.sql
d85c2619ae0ec3beddee3fe39534255ed0044ed9db56fd38f1e6e59d2d0588fe  packages/db/prisma/migrations/20261223001100_agent_reasoning_effort/migration.sql
bfc70c9fb56c2f0554d7fe40e5f7fcc8beb483b8f9056d2a6ca6e5509f4494db  packages/db/prisma/migrations/20261223001200_agent_reasoning_effort_validate/migration.sql
a962413caa7b38d1793b44b127621e27c0296b94cfae177aabd0c796ec4c6636  packages/db/prisma/migrations/20261223001300_hosted_usage/migration.sql
f5e9262fc119de38702a625eebc4b8af021e8551ba49bac4496526ab388e22ec  packages/db/prisma/migrations/20261223001400_bench_run_rubric_hash/migration.sql
dae4df9726d796a14f95030ea6e46dad68b9d97ffaa0aaba9972b8933c997ce7  packages/db/prisma/migrations/20261223001500_bench_run_rubric_hash_validate/migration.sql
26fdea27f2e0cfe1b0ae2ebb7236695e6e2ed984d9a010fabe9bc981b3543328  packages/db/prisma/migrations/20261223001600_watch_phone_signature/migration.sql
be574e6caffd9fcde68110d265bd058aadfa1374e03e05dd43fe8bd3a18c9a26  packages/db/prisma/migrations/20261223001700_watch_phone_signature_validate/migration.sql
8f010f417223746ad6845ee2421a9bce32bdc0d3d0f49db2a29d651308792b73  packages/db/prisma/migrations/20261223001800_spend_session_code_holds/migration.sql
443eae0bfb4ef07ca14b04e6f2ac64a9ba88662686f851cd3443f1864af91f56  packages/db/prisma/migrations/20261223001900_spend_session_code_holds_validate/migration.sql
b2620aff91c6d4d7a52aca2f158f448086bc4ca5ff6de1cf9c9edabd2a3ad020  packages/db/prisma/migrations/20261223002000_webhook_sender_grants/migration.sql
1703446a2867625787bffe0d0de6d2196e7c75c4254b19db2659ebb72ea830d0  packages/db/prisma/migrations/20261223002100_connector_spend_scale/migration.sql
29937d39cfe068cf95b76112946ec2b8adf78805ee36dfc8cdd7b2c45f47bd78  packages/db/prisma/migrations/20261223002200_schedule_work_sessions/migration.sql
00e5e2b6ac9343a9a3b45cfe384eb6f50e5178a48eaee14bdb473c0b607ec06d  packages/db/prisma/migrations/20261223002300_schedule_work_sessions_live/migration.sql
1ede0d8d130115e95895d970acd9eb4ffa793c0ec12c3bb241158ab22e0f66d1  packages/db/prisma/migrations/20261223002400_schedule_work_sessions_validate/migration.sql
0fb2e43f77e26642991ae5a053e69c48cc82080e25617ccd5ab5650f71bd601b  packages/db/prisma/migrations/20261223002500_schedule_work_sessions_schedule_idx/migration.sql
b566e7bbb20d8a5261b5c98bd07cfa97ef047029e5e1c8beab84bcc6533bfc67  packages/db/prisma/migrations/20261224000000_assignment_ended_reason/migration.sql
06a8ad95dd045be33e9d7c112c42bdd431f00fd0745404bb597611dc64fcd305  packages/db/prisma/migrations/20261224000100_assignment_ended_reason_validate/migration.sql
e5b7d06f5ebfa0a20cc5c7c65609c89dcfdf6dd04c6e5254d68002199f7c3cc9  packages/db/prisma/migrations/20261224000200_execution_effects_unsettled_idx/migration.sql
7f29db0abccf5649a6885b81d779ba8ddd3df3404dd2df6f2dc4f6ba3d316647  packages/db/prisma/migrations/20261224000300_paired_stop_executing_run/migration.sql
5e7cad5afc43315e74db934754abf55e17801e792e182d6b1797bf87dce7b4e7  packages/db/prisma/migrations/20261224000400_phone_installations/migration.sql
9d261a250ed41c8b37422f4f42a22dfe2e98a274135165aff7498f8adf773394  packages/db/prisma/migrations/20261224000500_phone_installations_validate/migration.sql
152d9dc44d24a7d760ae27338165c745a387d4c7f81e8b2c5d9f94cf96b98590  packages/db/prisma/migrations/20261224000600_watch_decision_commit/migration.sql
a7d81c327de69331fbc2c16204e13984f4ba6fbe6c1b148eb00bdb796deab2f3  packages/db/prisma/migrations/20261224000700_watch_decision_commit_validate/migration.sql
9cc45b2f2577c8ad098ef6dd0736f2d78faa4bd9c98943effa803c855da45475  packages/db/prisma/migrations/20261224000800_rls_fail_closed_switch/migration.sql
6980507448243bed0ed295aa1c73109bd98572c72d2070c9cd2407703a32c4e0  packages/db/prisma/migrations/20261225000100_users_token_version/migration.sql
e8a5cd9219c98c6c942ed2268ebedf4f99beb582e1254e26994768919840b7d9  packages/db/prisma/migrations/20261225000110_users_authority_version/migration.sql
f3c2b7389895f2bfe732b3e22b7eafbf8b0bdd10c35bcbfbb75df65e71aa1fcf  packages/db/prisma/migrations/20261225000200_second_steps/migration.sql
95f4a4280359c98a6b49b2dc185ba28d366f45c0f30f709fcb7684a617fb87a4  packages/db/prisma/migrations/20261225090000_index_build_limits/migration.sql
8c22159d7f1e8205947ccda2c5de7e0f08b61547a562a9fcdd07a55edba69483  packages/db/prisma/migrations/20261225100000_runs_pipeline_created_idx/migration.sql
4ca874b131d8d79a8dfb9872a0929945fae9fb31541aecbd9f4597ad3b40fdc7  packages/db/prisma/migrations/20261225100100_run_steps_agent_created_idx/migration.sql
bf71e00292467d7bb2fb15c8d447914e74aca56ff32a255d0286ecf0576c617e  packages/db/prisma/migrations/20261225100200_tool_calls_tool_created_idx/migration.sql
d4ea47ae21e78ed1e7443b297e514b1daca8e16324934919bcc7664c5ed6a120  packages/db/prisma/migrations/20261225100300_memory_edges_to_idx/migration.sql
cf3bd2c1f1a82ef0b9c6e80c8139379fd2ed6d5b434545eb89d030354e48b580  packages/db/prisma/migrations/20261225100400_handoff_ledger_run_step_idx/migration.sql
b61391ea36852972a34be3dbbf8e6917bb289eb76cb5c26339023d77222fd39c  packages/db/prisma/migrations/20261225100500_run_loop_receipts_run_idx/migration.sql
5010faad9d86ad057bbad6d14d66b890683adeedaeb34e8f81679d693ab7bc67  packages/db/prisma/migrations/20261225100600_run_tool_completions_run_idx/migration.sql
23d0b6c4fcedab6b8fe42974b8d99f542a9571fc0027b6136316345e41edd1bb  packages/db/prisma/migrations/20261225100700_artifact_reviews_run_idx/migration.sql
c98958a4ee9d3af3f085e04bf8695de46b32d8a2c4dba5f7f32be8076a89ba52  packages/db/prisma/migrations/20261225100800_memory_items_context_idx/migration.sql
b2a859314252a73f704749b4c6b497d5004b19e2acd7575866cfc24c2838ded9  packages/db/prisma/migrations/20261225110000_run_owner/migration.sql
83ff0185d307968ce422eb9babe987b629227d06dc994ba3394b49902d531898  packages/db/prisma/migrations/20261225120000_outside_ask_type/migration.sql
4c9b14e8b7342a11024587482b84a1c3d5c4daf0f24c97789934b24ca1e0fa8e  packages/db/prisma/migrations/20261225160000_approvals_wait/migration.sql
6208680dcd7d1e2e77be979c01f9976550bf6b19be4bcae549b1798ea77b91f6  packages/db/prisma/migrations/20261226170000_rerun_claim/migration.sql
037c11a528b53fad1e4fbe40654bb518162723cf5b2f46742b44835fe2c83e07  packages/db/prisma/migrations/20261226200000_rerun_loop_receipts/migration.sql
62a67622cc98fe3ea560b87293e5361d518fd5a1687b60189bd08d4991c037e8  packages/db/prisma/migrations/20261228010000_spend_records_append_only/migration.sql
ba22555a69f7f562b531a764f140c390ce06b065e079254546d86e5d1fbf75c3  packages/db/prisma/migrations/20261228020000_index_build_limits_2/migration.sql
81aa91e02c69e707c8549ab57d60b4bb254a5e7523ec8997e817754da4fa2522  packages/db/prisma/migrations/20261228020100_approvals_decided_by_idx/migration.sql
1996fc5e1f9826424c77b59c567e24a61bf977134f5fd7769453aadce9423d89  packages/db/prisma/migrations/20261228020200_media_assets_company_idx/migration.sql
a369f3ef7bc86c825d99919c7c97107b42740145667b4307df834a3cf1d87e8d  packages/db/prisma/migrations/20261228020300_skill_reports_version_idx/migration.sql
17a415b1909d13b67418efa083c5104425eac9f308a13cdd353cb4f0982feab6  packages/db/prisma/migrations/20261230010000_memory_embedding_v2/migration.sql
60ab4cd3276c5bfd3696a18e5925104f656ac85123b1bc95bfd4261d75158014  packages/db/prisma/migrations/20261230010100_current_model_defaults/migration.sql
951c2b6a0fb3ccdc11e833d7a2d6871f5c7cf9cbf9fcefb627efe92f8508365d  packages/db/prisma/migrations/20261230010200_run_budget_append_only/migration.sql
194db0f72f553d5ce85c97ee3e48b4f4b621a250f67c48e25414a44fb2f6099f  packages/db/prisma/migrations/20261230020000_subscription_ends/migration.sql
9f6311d718f80d53e2a4a763cdfa7dae5a17ae0d8e5a0d08d755b1e183788cfc  packages/db/prisma/migrations/20261231100000_crash_report_consents/migration.sql
ed72d0c87f5305d2e960f760d3758cb1c309a762889637e05b0d9d3519b1406f  packages/db/prisma/migrations/20261231200000_skill_install_approval_retention/migration.sql
7ffd518fff3b2a3631f4a59569bd0ebcdbab7111136b18ec2e7940272a9f4360  packages/db/prisma/migrations/20261231210000_approval_session_stamp/migration.sql
bed8cd390a2e02f0320a9ca010fe5ddea98645ff7e27e5e479fabbf67e4245dd  packages/db/prisma/migrations/20261231220000_memory_agent_roles/migration.sql
59c9f55fe41efb3c1c9d9289dcf29835e9bd52b27e260a2e8ebf18a0d40ef015  packages/db/prisma/migrations/20270101100000_connector_free_mark/migration.sql
6158a26df2e4d3ce7bc419bb211aecca774c11c72dd054b2c4ce987de43d8390  packages/db/prisma/migrations/20270101110000_team_skills/migration.sql
2ea7ee639479982fb287278deb68a6b83172460318d1be8411590bbad6a72828  packages/db/prisma/migrations/20270101120000_artifact_draft_words/migration.sql
3f6a12ad4ff3cf93fda48dc1fedc2349aad123fecb8bd98c552f1cb2c8e275c8  packages/db/prisma/migrations/20270102100000_schedule_clock/migration.sql'
readonly REVIEWED_AFTER_V0213_MIGRATION_TREE_SHA256='2466a6f59b90e3376e2ddcc159e535454ba295ac325ab205968fad2f6b99be55'

die() { local code="$1"; shift; printf 'deploy-platform: %s\n' "$*" >&2; exit "$code"; }
require_value() { test -n "${!1:-}" || die "$EXIT_INPUT" "missing required input: $1"; }
is_digest_ref() { [[ "$1" =~ ^ghcr\.io/kocakkmustafa/braavolabs/(api|ui)@sha256:[0-9a-f]{64}$ ]]; }
safe_rm() { rm -rf -- "$1"; }

atomic_file() {
  local destination="$1" source="$2" phase="${3:-atomic}" temporary
  temporary="${destination}.tmp.$$"
  DEPLOY_WRITE_PHASE="$phase:copy" cp -p -- "$source" "$temporary" || return 1
  DEPLOY_WRITE_PHASE="$phase:file-sync" sync "$temporary" || return 1
  DEPLOY_WRITE_PHASE="$phase:rename" mv -f -- "$temporary" "$destination" || return 1
  DEPLOY_WRITE_PHASE="$phase:dir-sync" sync "$(dirname "$destination")" || return 1
}

resolve_running_ref() {
  local container="$1" repository="$2" image_id refs match count
  image_id="$(docker inspect --format '{{.Image}}' "$container")" || return 1
  refs="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image_id")" || return 1
  match="$(printf '%s\n' "$refs" | awk -v p="$repository@sha256:" 'index($0,p)==1')"
  count="$(printf '%s\n' "$match" | sed '/^$/d' | wc -l | tr -d ' ')"
  test "$count" = 1 || return 1
  printf '%s\n' "$match"
}

verify_pulled_ref() {
  local expected="$1" refs
  docker pull "$expected" >/dev/null || return 1
  refs="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$expected")" || return 1
  test "$(printf '%s\n' "$refs" | grep -Fxc -- "$expected")" = 1
}

# Every image the cutover and the backup profile will start must be on the host
# BEFORE the cutover: a pull failure after `up -d` would trigger a rollback of a
# healthy release. Images already present (digest-pinned api/ui, pinned sidecars)
# are left alone; a mutable tag that exists locally is not re-pulled, so a deploy
# never silently changes a running side service. Needs the override written first.
# Time limits (seconds, variables so tests can shorten them): image list 60, each
# pull 300, each inspection 30 (all capped by the remaining budget), whole step 900,
# checked before every return: an inspection that ends after the budget is a stop. A limit hit, or no usable `timeout`, returns 1 (the caller
# exits 67 before any migration or cutover); a limit is never read as success. After
# a timed-out pull the image is still inspected and must be present.
prepull_inspect() {
  # 0 present · 1 absent, failed or timed out (never read as present) · 2 no budget left (inspect not called)
  local image="$1" deadline="$2" inspect_limit="$3" remaining limit
  remaining=$((deadline - SECONDS)); test "$remaining" -gt 0 || return 2
  limit="$inspect_limit"; test "$remaining" -ge "$limit" || limit="$remaining"
  timeout -k 10 "$limit" docker image inspect -- "$image" >/dev/null 2>&1 || return 1
}

prepull_missing_images() {
  local images image list_limit pull_limit total_limit inspect_limit deadline remaining limit rc=0 irc
  list_limit="${PREPULL_LIST_TIMEOUT:-60}"; pull_limit="${PREPULL_PULL_TIMEOUT:-300}"
  total_limit="${PREPULL_TOTAL_TIMEOUT:-900}"; inspect_limit="${PREPULL_INSPECT_TIMEOUT:-30}"
  for limit in "$list_limit" "$pull_limit" "$total_limit" "$inspect_limit"; do
    case "$limit" in ""|*[!0-9]*|0) return 1 ;; esac
  done
  command -v timeout >/dev/null 2>&1 || return 1
  deadline=$((SECONDS + total_limit))
  remaining=$((deadline - SECONDS)); test "$remaining" -gt 0 || return 1
  limit="$list_limit"; test "$remaining" -ge "$limit" || limit="$remaining"
  if test "${worker_mode:-off}" = on; then
    # The worker image (same digest as the api) must be on the host before the cutover too.
    images="$(timeout -k 10 "$limit" docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
      -f "$compose_file" -f "$override_file" ${api_override_args[@]+"${api_override_args[@]}"} \
      --profile worker --profile backup config --images)" || return 1
  else
    images="$(timeout -k 10 "$limit" docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
      -f "$compose_file" -f "$override_file" ${api_override_args[@]+"${api_override_args[@]}"} \
      --profile backup config --images)" || return 1
  fi
  test -n "$(printf '%s\n' "$images" | sed '/^[[:space:]]*$/d')" || return 1
  remaining=$((deadline - SECONDS)); test "$remaining" -gt 0 || return 1
  while IFS= read -r image; do
    test -n "$image" || continue
    irc=0; prepull_inspect "$image" "$deadline" "$inspect_limit" || irc=$?
    case "$irc" in
      0) remaining=$((deadline - SECONDS)); test "$remaining" -gt 0 || return 1; continue ;;
      1) ;;
      *) return 1 ;;
    esac
    remaining=$((deadline - SECONDS)); test "$remaining" -gt 0 || return 1
    limit="$pull_limit"; test "$remaining" -ge "$limit" || limit="$remaining"
    rc=0
    timeout -k 10 "$limit" docker pull -- "$image" >/dev/null || rc=$?
    case "$rc" in 0|124|137) ;; *) return 1 ;; esac
    prepull_inspect "$image" "$deadline" "$inspect_limit" || return 1
    remaining=$((deadline - SECONDS)); test "$remaining" -gt 0 || return 1
  done <<EOF
$images
EOF
}

# Optional dedicated worker (BRA-117). SEPARATE_WORKER=true in the host .env turns it on;
# unset or false leaves every code path below exactly as it was (worker_mode=off).
# worker_mode is "on" or "off". The value is read with a key-only grep; no other .env line is read.
#
# env_file_value KEY: the last "KEY=value" line (an `export ` prefix and spaces around the equals sign
# are accepted), trimmed and unquoted; empty when the key is absent. Only that key's line is read.
env_file_value() {
  local line value
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$env_file" | tail -n 1 || true)"
  value="${line#*=}"
  value="${value%$'\r'}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  value="${value#\"}"; value="${value%\"}"
  value="${value#\'}"; value="${value%\'}"
  printf '%s' "$value"
}

# Longest drain the worker service's stop_grace_period (40 s in compose.prod.yaml) covers: the drain wait,
# the 5 s force-exit margin in runStandaloneWorker and 5 s for closing Redis/Prisma/telemetry.
readonly WORKER_MAX_DRAIN_MS=30000

resolve_worker_mode() {
  local value drain
  worker_mode=off
  value="$(env_file_value SEPARATE_WORKER)"
  case "$value" in
    ''|false) return 0 ;;
    true) worker_mode=on ;;
    *) return 1 ;;
  esac
  drain="$(env_file_value RUN_WORKER_DRAIN_TIMEOUT_MS)"
  # Fail closed: the worker reads this with Number(), so "4.5e4" means 45000 there; anything that is not
  # plain digits stops the release instead of skipping the stop-grace check.
  case "$drain" in
    '') ;;
    *[!0-9]*) return 1 ;;
    *) test "$drain" -le "$WORKER_MAX_DRAIN_MS" || return 1 ;;
  esac
}

# A container named aicos-worker must belong to this compose project's worker service before the script
# stops or removes it, or reads its image as the rollback target.
verify_worker_labels() {
  test "$(container_label aicos-worker com.docker.compose.project)" = "$COMPOSE_PROJECT" &&
  test "$(container_label aicos-worker com.docker.compose.service)" = worker
}

# With a worker image the API is told to leave the pipeline-runs queue to the worker; without one the
# override is byte-for-byte the historical api/ui pair.
write_override() {
  local api="$1" ui="$2" destination="$3" worker="${4:-}" source
  source="${destination}.source.$$"
  umask 077
  if test -n "$worker"; then
    printf 'services:\n  api:\n    image: %s\n    environment:\n      RUN_WORKER_ENABLED: "false"\n  ui:\n    image: %s\n  worker:\n    image: %s\n' \
      "$api" "$ui" "$worker" > "$source" || return 1
  else
    printf 'services:\n  api:\n    image: %s\n  ui:\n    image: %s\n' "$api" "$ui" > "$source" || return 1
  fi
  atomic_file "$destination" "$source" || { safe_rm "$source"; return 1; }
  safe_rm "$source"
}

compose() {
  if test "${worker_mode:-off}" = on; then
    docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
      -f "$compose_file" -f "$override_file" ${api_override_args[@]+"${api_override_args[@]}"} --profile worker "$@"
  else
    docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
      -f "$compose_file" -f "$override_file" ${api_override_args[@]+"${api_override_args[@]}"} "$@"
  fi
}

# Before any migration or cutover: the candidate must really define the worker AND the API must really
# be off the queue, otherwise two consumers (or none) would be started. The rendered config is only
# counted, never printed (it holds secret values).
verify_worker_topology() {
  local rendered
  rendered="$(compose config 2>/dev/null)" || return 1
  printf '%s\n' "$rendered" | grep -Eq '^  worker:$' || return 1
  test "$(printf '%s\n' "$rendered" | grep -Ec '^[[:space:]]+RUN_WORKER_ENABLED:')" = 1 || return 1
  printf '%s\n' "$rendered" | grep -Eq '^[[:space:]]+RUN_WORKER_ENABLED: "?false"?$' || return 1
}

container_label() {
  local container="$1" label="$2"
  docker inspect --format "{{ index .Config.Labels \"$label\" }}" "$container"
}

# Host overrides the API was created with (BRA-045 signing, EKP-01): Docker records every compose file
# in the container's config_files label, in order. The release's compose and digest override come
# first; any later entry is a file the host operator added (e.g. the root-only, API-only signing
# override). A recreate that drops one would silently remove its settings, so every compose call
# passes the same extra files with -f, in the same order. Each extra entry must be an existing regular
# file under $app_root (or in the root account's home, see the end of this comment), its own real path (no symlink anywhere below $app_root), owned by root, not
# group/other-writable, in folders below $app_root that are root-owned and not group/other-writable,
# not under releases/ or incoming/, not a duplicate, and API-environment-only in shape (see
# override_shape_ok: no image, env_file, include, extends, other service or DATABASE_URL). At most six
# extras (eight files). Paths and contents are never printed: only the count, or on refusal one fixed
# check word. Fills api_override_files / api_override_args; returns 1 on any doubt.
# An extra may also live in the root account's home (/root), where the protected API-only signing override
# lies beside its key on purpose, outside $app_root and every release. There the rules are stricter and the
# same as in scripts/app-role-cutover-remote.sh (HOST_SECRET_ROOT): the file and every folder from its own
# up to /root itself must be owned by root and have no group/other permission bit at all (0600/0700 style).
# This script runs as root (sudo bash), so it and docker compose can read the file there.
# Set here, so nothing from outside can turn it on: only the entry --look-api-override does, in a process that never
# deploys. There a refusal is noted and the checks go on, so that one look names every reason; the entry answers
# go-on only when none was noted. A deploy always ends at the first refusal.
look_mode=0
look_refused=0
override_refused() { look_refused=1; printf 'deploy-platform: host override refused check=%s\n' "$1" >&2; test "$look_mode" = 1; }
# Names the step a look has reached; a deploy prints nothing here.
look_check() { test "$look_mode" != 1 || printf 'deploy-platform: look check=%s\n' "$1" >&2; }

# Exit 0 only when the file is exactly `services:` > `api:` > `environment:` with one or more
# variables (map `KEY: value`, block scalar `KEY: |` with lines indented 8+, or list `- KEY=value`),
# plus blank and comment lines. Anything else (flow style, anchors, aliases, tags, quoted keys,
# another service or key) fails closed. The same content as one line of JSON is accepted too (compose reads it as
# YAML): {"services":{"api":{"environment":{"KEY":"value"}}}} with text values only, no other escape than
# \" \\ \n \r \t, nothing beside or behind it. Nothing of the file is printed: a refusal prints one fixed word that
# names the broken rule (shape-cr, shape-json, shape-indent, shape-top, shape-service, shape-section, shape-key,
# shape-value, shape-line, shape-empty; for a line of JSON shape-json-frame, shape-json-list, shape-json-pair,
# shape-json-tail, shape-json-line). A look prints the word of every rule that is broken.
override_shape_ok() {
  LC_ALL=C awk -v all="$look_mode" '
    function no(word) { if (!(word in said)) { said[word] = 1; print word }; bad = 1; if (all != 1) exit 1 }
    function forbidden(key) { return key ~ /DATABASE_URL/ || key == "RUN_WORKER_ENABLED" || key ~ /^(NODE|LD)_/ }
    function json(s,   key, next_char) {
      if (!match(s, /^[ ]*[{][ ]*"services"[ ]*:[ ]*[{][ ]*"api"[ ]*:[ ]*[{][ ]*"environment"[ ]*:[ ]*/)) { no("shape-json-frame"); return }
      s = substr(s, RLENGTH + 1)
      if (substr(s, 1, 1) != "{") { no("shape-json-list"); return }
      s = substr(s, 2)
      while (match(s, /^[ ]*"[A-Z][A-Z0-9_]*"[ ]*:[ ]*"([^"\\\001-\037\177]|\\["\\nrt])*"[ ]*/)) {
        key = substr(s, 1, RLENGTH); next_char = substr(s, RLENGTH + 1, 1); s = substr(s, RLENGTH + 2)
        sub(/^[ ]*"/, "", key); sub(/".*/, "", key)
        if (forbidden(key)) no("shape-key")
        vars++
        if (next_char == "}") { if (s !~ /^[ ]*[}][ ]*[}][ ]*[}][ ]*$/) no("shape-json-tail"); return }
        if (next_char != ",") { no("shape-json-pair"); return }
      }
      no("shape-json-pair")
    }
    BEGIN { state = 0; block = 0; bad = 0; vars = 0 }
    # YAML also ends a line at U+0085, U+2028 and U+2029, awk does not: behind one a comment could hide more of the file.
    index($0, "\302\205") || index($0, "\342\200\250") || index($0, "\342\200\251") { no("shape-cr") }
    /\r/ { no("shape-cr"); sub(/\r$/, "") }
    block && (/^        / || /^[ ]*$/) { next }
    { block = 0 }
    /^[ ]*$/ || /^[ ]*#/ { next }
    state == 4 { no("shape-json-line"); next }
    state == 0 && /^[ ]*[{]/ { state = 4; json($0); next }
    state == 0 && $0 == "services:" { state = 1; next }
    state == 1 && $0 == "  api:" { state = 2; next }
    state == 2 && $0 == "    environment:" { state = 3; next }
    state == 3 && (/^      [A-Z][A-Z0-9_]*:$/ || /^      [A-Z][A-Z0-9_]*: /) {
      key = $0; sub(/^      /, "", key); sub(/:.*/, "", key)
      if (forbidden(key)) no("shape-key")
      value = $0; sub(/^      [A-Z][A-Z0-9_]*:[ ]*/, "", value)
      if (value ~ /^[|>][-+]?$/) block = 1
      else if (value ~ /^[{[&*!%@`]/) no("shape-value")
      vars++; next
    }
    state == 3 && /^      - [A-Z][A-Z0-9_]*=/ {
      key = $0; sub(/^      - /, "", key); sub(/=.*/, "", key)
      if (forbidden(key)) no("shape-key")
      vars++; next
    }
    state == 0 && /^[ ]*"/ { no("shape-json"); next }
    state < 3 && /^[ \t]*(services|api|environment):[ \t]*$/ { no("shape-indent"); next }
    state == 0 { no("shape-top"); next }
    state == 1 { no("shape-service"); next }
    state == 2 || /^ ? ? ? ? ?[^ ]/ { no("shape-section"); next }
    { no("shape-line") }
    END {
      if (!bad && (state < 3 || vars < 1)) { print "shape-empty"; bad = 1 }
      exit bad
    }
  ' "$1" 2>/dev/null
}

# Compose warns about a variable it cannot find by its name, so a bare `$` in the middle of a secret value
# would put a piece of that value into the deploy log. In a file of the root account's home a `$` is therefore
# only accepted as `$$` (a literal one), `${NAME}` or `${NAME:-default}`, and an escape that could hide one
# (\x, \u, \U) not at all. Only comments above `environment:` are skipped: below it a `#` line can be value text.
override_dollars_ok() {
  LC_ALL=C awk '
    $0 == "    environment:" { values = 1 }
    !values && /^[ ]*#/ { next }
    /\\[xuU]/ { bad = 1; exit }
    { gsub(/\$\$/, ""); gsub(/\$\{[A-Z][A-Z0-9_]*(:-[^${}]*)?\}/, ""); if (index($0, "$")) { bad = 1; exit } }
    END { exit bad ? 1 : 0 }
  ' "$1" 2>/dev/null
}

# $1 (type $2: f or d) owned by uid $3 with no group/other permission bit at all; find never follows $1.
override_root_only() {
  local found
  found="$(find "$1" -maxdepth 0 -type "$2" -user "$3" ! -perm -040 ! -perm -020 ! -perm -010 \
    ! -perm -004 ! -perm -002 ! -perm -001 -print 2>/dev/null)" || return 1
  test "$found" = "$1"
}

verify_api_overrides() {
  local extras="$1" file dir seen=',' root_real file_real owner_uid=0 found count word words
  local secret_root=/root base base_real
  api_override_files=(); api_override_args=()
  test -n "$extras" || return 0
  # Only a hermetic test root (never the production root) may use the test user as owner. There
  # "<parent of the test root>/root-home" plays /root, and DEPLOY_TEST_ROOT_UID can name another owner.
  if test "${DEPLOY_HERMETIC_TEST:-0}" = 1 && test "$app_root" != /opt/braavolabs; then
    owner_uid="${DEPLOY_TEST_ROOT_UID:-$(id -u)}"; secret_root="${app_root%/*}/root-home"
  fi
  [[ "$extras" =~ ^[A-Za-z0-9._/,-]+$ ]] || { override_refused label; return 1; }
  case "$extras" in ,*|*,|*,,*) override_refused label; return 1 ;; esac
  root_real="$(realpath -- "$app_root" 2>/dev/null)" || { override_refused realpath; return 1; }
  IFS=',' read -r -a api_override_files <<< "$extras"
  test "${#api_override_files[@]}" -ge 1 && test "${#api_override_files[@]}" -le 6 || override_refused count || return 1
  for file in "${api_override_files[@]}"; do
    case "$file" in
      "$app_root"/*) base="$app_root" ;;
      "$secret_root"/*) base="$secret_root" ;;
      *) override_refused place || return 1; continue ;;
    esac
    case "$file" in *//*|*/./*|*/../*|*/.|*/..) override_refused path || return 1; continue ;; esac
    case "$file" in "$app_root"/releases/*|"$app_root"/incoming/*) override_refused path || return 1 ;; esac
    [[ "${file#"$base"/}" =~ ^[A-Za-z0-9._/-]+\.ya?ml$ ]] || override_refused path || return 1
    case "$seen" in *",$file,"*) override_refused duplicate || return 1 ;; esac
    seen="$seen$file,"
    test -f "$file" && test ! -L "$file" || { override_refused file || return 1; continue; }
    dir="${file%/*}"
    if test "$base" = "$secret_root"; then
      override_root_only "$file" f "$owner_uid" || override_refused owner || return 1
      # Every folder from the file's own up to and including the secret root.
      while :; do
        override_root_only "$dir" d "$owner_uid" || override_refused parent || return 1
        test "$dir" != "$secret_root" || break
        dir="${dir%/*}"
      done
      base_real="$(realpath -- "$secret_root" 2>/dev/null)" || { override_refused realpath; return 1; }
    else
      found="$(find "$file" -maxdepth 0 -type f -user "$owner_uid" ! -perm -020 ! -perm -002 -print 2>/dev/null)" || found=''
      test "$found" = "$file" || override_refused owner || return 1
      # Every folder between $app_root and the file: nobody but root may swap the file after this check.
      while test "$dir" != "$app_root"; do
        found="$(find "$dir" -maxdepth 0 -type d -user "$owner_uid" ! -perm -020 ! -perm -002 -print 2>/dev/null)" || found=''
        test "$found" = "$dir" && test ! -L "$dir" || override_refused parent || return 1
        dir="${dir%/*}"
      done
      base_real="$root_real"
    fi
    file_real="$(realpath -- "$file" 2>/dev/null)" || file_real=''
    test "$file_real" = "$base_real${file#"$base"}" || override_refused realpath || return 1
    words="$(override_shape_ok "$file")" || {
      for word in ${words:-shape}; do override_refused "$word" || return 1; done
    }
    count="$(grep -c 'DATABASE_URL' "$file" 2>/dev/null || :)"
    test "$count" = 0 || override_refused database-url || return 1
    test "$base" != "$secret_root" || override_dollars_ok "$file" || override_refused dollar || return 1
    api_override_args+=(-f "$file")
  done
}

verify_compose_identity() {
  local container expected_service config_files working_dir relative identity_release=''
  local api_extras='' ui_extras='' extras
  local identity_root expected_config expected_work journal releases_real identity_real
  local journal_release journal_state journal_result journal_api journal_ui
  local journal_previous_api journal_previous_ui
  for container in aicos-api aicos-ui aicos-postgres aicos-redis; do
    case "$container" in
      aicos-api) expected_service=api ;;
      aicos-ui) expected_service=ui ;;
      aicos-postgres) expected_service=postgres ;;
      aicos-redis) expected_service=redis ;;
      *) return 1 ;;
    esac
    test "$(container_label "$container" com.docker.compose.project)" = "$COMPOSE_PROJECT" || return 1
    test "$(container_label "$container" com.docker.compose.service)" = "$expected_service" || return 1
    config_files="$(container_label "$container" com.docker.compose.project.config_files)" || return 1
    working_dir="$(container_label "$container" com.docker.compose.project.working_dir)" || return 1
    test "$(docker inspect --format "{{with index .NetworkSettings.Networks \"$COMPOSE_NETWORK\"}}present{{end}}" "$container")" = present || return 1

    # Cutovers intentionally recreate only api/ui (`--no-deps`). The stateful
    # postgres/redis containers therefore keep the canonical bootstrap labels;
    # requiring release labels on them made a healthy restored deployment fail
    # preflight with exit 66 forever. Bind those long-lived services to their
    # exact canonical identity, while the two replaceable application services
    # must share one sealed release identity below.
    case "$container" in
      aicos-postgres|aicos-redis)
        test "$config_files" = "$app_root/app/ENV/compose.prod.yaml" || return 1
        test "$working_dir" = "$app_root/app/ENV" || return 1
        continue
        ;;
    esac

    relative="${config_files#"$app_root/releases/"}"
    test "$relative" != "$config_files" || return 1
    test "${relative#*/}" != "$relative" || return 1
    test -z "$identity_release" || test "${relative%%/*}" = "$identity_release" || return 1
    identity_release="${relative%%/*}"
    [[ "$identity_release" =~ ^[0-9a-f]{40}$ ]] || return 1
    identity_root="$app_root/releases/$identity_release"
    expected_config="$identity_root/input/ENV/compose.prod.yaml,$identity_root/compose.digest-override.yaml"
    expected_work="$identity_root/input/ENV"
    # The release pair first, then (API only, or the UI after a deploy that already carried them)
    # the host overrides; verify_api_overrides checks those after the loop.
    case "$config_files" in
      "$expected_config") extras='' ;;
      "$expected_config",*)
        extras="${config_files#"$expected_config",}"
        test -n "$extras" || { override_refused label; return 1; } ;;
      *) return 1 ;;
    esac
    if test "$container" = aicos-api; then api_extras="$extras"; else ui_extras="$extras"; fi
    test "$working_dir" = "$expected_work" || return 1
  done

  test -n "$identity_release" || return 1
  # The UI never has overrides of its own: none, or exactly the API's (a compose up of api and ui
  # labels both with the same file list).
  test -z "$ui_extras" || test "$ui_extras" = "$api_extras" || override_refused ui-mismatch || return 1
  look_check identity
  releases_real="$(realpath -- "$app_root/releases")" || return 1
  identity_real="$(realpath -- "$identity_root")" || return 1
  test "$identity_real" = "$releases_real/$identity_release" || return 1
  test "$(realpath -- "$identity_root/input/ENV/compose.prod.yaml")" = "$identity_real/input/ENV/compose.prod.yaml" || return 1
  test "$(realpath -- "$identity_root/compose.digest-override.yaml")" = "$identity_real/compose.digest-override.yaml" || return 1
  test "$(realpath -- "$identity_root/input/ENV")" = "$identity_real/input/ENV" || return 1
  verify_api_overrides "$api_extras" || return 1
  # Only accepted files are rendered: compose follows what a file names, so a look that noted a refusal stops short of it.
  if test -n "$api_extras" && test "$look_refused" = 0; then
    # The live files must still render together (quietly: compose warnings and errors name files).
    timeout -k 10 60 docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
      -f "$identity_root/input/ENV/compose.prod.yaml" -f "$identity_root/compose.digest-override.yaml" \
      ${api_override_args[@]+"${api_override_args[@]}"} config -q >/dev/null 2>&1 || override_refused render || return 1
  fi
  look_check journal

  journal="$identity_root/release.json"
  test -f "$journal" && test ! -L "$journal" || return 1
  journal_release="$(json_field release "$journal")" || return 1
  journal_state="$(json_field state "$journal")" || return 1
  journal_result="$(json_field result "$journal")" || return 1
  journal_api="$(json_field api "$journal")" || return 1
  journal_ui="$(json_field ui "$journal")" || return 1
  journal_previous_api="$(json_field previousApi "$journal")" || return 1
  journal_previous_ui="$(json_field previousUi "$journal")" || return 1
  test "$journal_release" = "$identity_release" || return 1
  is_digest_ref "$journal_api" && is_digest_ref "$journal_ui" || return 1
  is_digest_ref "$journal_previous_api" && is_digest_ref "$journal_previous_ui" || return 1

  if test "$identity_release" = "$release_commit"; then
    # A restarted candidate may have stopped at any durable transition between
    # staging and commit. Bind both digest pairs to this invocation, then let
    # remote_main resume a complete candidate or roll back a partial cutover.
    test "$journal_api" = "$api_ref" && test "$journal_ui" = "$ui_ref" || return 1
    test "$journal_previous_api" = "$previous_api" && test "$journal_previous_ui" = "$previous_ui" || return 1
    case "$journal_state:$journal_result" in
      CAPTURE_PREVIOUS:complete|STAGE_RELEASE:complete|MIGRATE_CANDIDATE:pending|MIGRATE_CANDIDATE:complete|MIGRATE_CANDIDATE:failed|MIGRATE_CANDIDATE:rejected|CUTOVER:pending|CUTOVER:complete|VERIFY_TARGET:pending|VERIFY_TARGET:complete|COMMIT_RELEASE:pending|COMMIT_RELEASE:success|ROLLBACK_APPLICATION:pending|ROLLBACK_APPLICATION:restored|ROLLBACK_APPLICATION:failed) ;;
      *) return 1 ;;
    esac
    { test "$active_api" = "$journal_api" || test "$active_api" = "$journal_previous_api"; } || return 1
    { test "$active_ui" = "$journal_ui" || test "$active_ui" = "$journal_previous_ui"; } || return 1
  elif test "$journal_state" = ROLLBACK_APPLICATION && test "$journal_result" = restored; then
    # After an earlier failed release, Docker legitimately retains that
    # release's config/workdir labels while its override restores previous-good.
    test "$journal_previous_api" = "$previous_api" && test "$journal_previous_ui" = "$previous_ui" || return 1
    test "$active_api" = "$journal_previous_api" && test "$active_ui" = "$journal_previous_ui" || return 1
  elif test "$identity_release" = "$previous_release"; then
    # A clean previous release must be a fully committed journal whose primary
    # image pair is exactly the durable authority loaded above.
    test "$journal_state" = COMMIT_RELEASE && test "$journal_result" = success || return 1
    test "$journal_api" = "$previous_api" && test "$journal_ui" = "$previous_ui" || return 1
    test "$active_api" = "$journal_api" && test "$active_ui" = "$journal_ui" || return 1
  else
    return 1
  fi
}
now_utc() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

journal_transition() {
  local state="$1" result="$2" source="$journal_dir/.record.$$" record worker_extra=''
  transition_seq=$((transition_seq + 1))
  record="$journal_dir/$(printf '%04d' "$transition_seq")-${state}.json"
  umask 077
  # Worker fields exist only when the dedicated worker is on; off keeps the record byte-identical.
  if test "${worker_mode:-off}" = on; then
    printf -v worker_extra ',"worker":"%s","previousWorker":"%s","previousWorkerContainer":"%s"' \
      "$api_ref" "$previous_worker" "$previous_worker_container"
  fi
  printf '{"schema":1,"sequence":%d,"at":"%s","release":"%s","tuple":"%s","api":"%s","ui":"%s","previousApi":"%s","previousUi":"%s","previousApiContainer":"%s","previousUiContainer":"%s","migration":"%s","cutover":"%s","health":"%s","backup":"%s","rollback":"%s"%s,"state":"%s","result":"%s"}\n' \
    "$transition_seq" "$(now_utc)" "$release_commit" "$release_tuple" "$api_ref" "$ui_ref" \
    "$previous_api" "$previous_ui" "$previous_api_container" "$previous_ui_container" \
    "$migration_result" "$cutover_result" "$health_result" "$backup_result" \
    "$rollback_result" "$worker_extra" "$state" "$result" > "$source" || return 1
  atomic_file "$record" "$source" "transition-$state-record" || { safe_rm "$source"; return 1; }
  atomic_file "$journal" "$record" "transition-$state-current" || { safe_rm "$source"; return 1; }
  safe_rm "$source" || return 1
  test "$(sed -n 's/.*\"state\":\"\([^\"]*\)\".*/\1/p' "$journal")" = "$state"
}

health_command_budget() {
  local remaining=$(( $1 - SECONDS )) limit="$2"
  test "$remaining" -gt 0 || return 1
  if test "$remaining" -gt "$limit"; then remaining="$limit"; fi
  printf '%s\n' "$remaining"
}

health_inspect() {
  local budget
  budget="$(health_command_budget "$2" 5)" || return 1
  # Inspect is read-only. A stuck Docker client must not outlive readiness.
  timeout --signal=KILL "$budget" docker inspect --format "$3" "$1"
}

health_https_200() {
  local budget status
  budget="$(health_command_budget "$2" 15)" || return 1
  status="$(curl --disable --proto '=https' --max-redirs 0 --fail --silent --show-error \
    --connect-timeout 5 --max-time "$budget" --limit-rate 64K --output /dev/null --write-out '%{http_code}' "$1")" || return 1
  test "$status" = 200
}

verify_health() {
  local deadline=$((SECONDS + 90)) attempt state starting pause api_state ui_state backup_running worker_state
  local health_format='{{.State.Running}}:{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}'
  # One shared deadline covers Docker polling and all HTTPS probes. Only a
  # running, explicitly starting container is retryable; missing/error/unhealthy
  # is never silently promoted to ready. No initial blind startup sleep.
  for ((attempt=1; attempt<=30; attempt++)); do
    api_state="$(health_inspect aicos-api "$deadline" "$health_format")" || return 1
    ui_state="$(health_inspect aicos-ui "$deadline" "$health_format")" || return 1
    backup_running="$(health_inspect aicos-backup "$deadline" '{{.State.Running}}')" || return 1
    test "$backup_running" = true || return 1
    worker_state=''
    if test "${health_worker:-0}" = 1; then
      worker_state="$(health_inspect aicos-worker "$deadline" "$health_format")" || return 1
    fi
    starting=0
    for state in "$api_state" "$ui_state" ${worker_state:+"$worker_state"}; do
      case "$state" in
        true:healthy) ;;
        true:starting) starting=1 ;;
        *) return 1 ;;
      esac
    done
    if test "$starting" = 0; then
      health_https_200 https://api.braavolabs.com/health "$deadline" &&
      health_https_200 https://www.braavolabs.com/ "$deadline" &&
      health_https_200 https://app.braavolabs.com/login "$deadline"
      return "$?"
    fi
    test "$attempt" -lt 30 || return 1
    pause="$(health_command_budget "$deadline" 2)" || return 1
    sleep "$pause" || return 1
  done
  return 1
}

# --no-deps, so both services are named: without it compose follows depends_on to postgres and
# recreates the live database container as soon as its compose block changed. Its new labels
# would then fail verify_compose_identity (exit 66) on every later deploy.
start_backup_services() {
  compose --profile backup up -d --no-deps postgres-backup-offsite postgres-backup
}

rollback_application() {
  rollback_result=pending
  journal_transition ROLLBACK_APPLICATION pending || return 1
  if test "${worker_mode:-off}" = on && test -n "$previous_worker"; then
    # A worker was already running before this release: it comes back on its previous image and the
    # API stays off the queue.
    health_worker=1
    write_override "$previous_api" "$previous_ui" "$override_file" "$previous_worker" || return 1
    compose up -d --no-deps api ui worker || return 1
  elif test "${worker_mode:-off}" = on; then
    # First enablement: back to the in-process topology. Stop the worker first so it never overlaps
    # with an API that consumes the queue again.
    health_worker=0
    write_override "$previous_api" "$previous_ui" "$override_file" || return 1
    compose rm -sf worker || return 1
    compose up -d --no-deps api ui || return 1
  else
    write_override "$previous_api" "$previous_ui" "$override_file" || return 1
    # A stale worker (switch turned off after a deploy with it on) stays removed.
    if test "${worker_stale:-0}" = 1; then compose --profile worker rm -sf worker || return 1; fi
    compose up -d --no-deps api ui || return 1
  fi
  start_backup_services || return 1
  verify_health || return 1
  test "$(resolve_running_ref aicos-api ghcr.io/kocakkmustafa/braavolabs/api)" = "$previous_api" || return 1
  test "$(resolve_running_ref aicos-ui ghcr.io/kocakkmustafa/braavolabs/ui)" = "$previous_ui" || return 1
  if test "${health_worker:-0}" = 1; then
    test "$(resolve_running_ref aicos-worker ghcr.io/kocakkmustafa/braavolabs/api)" = "$previous_worker" || return 1
  fi
  atomic_file "$previous_good" "$previous_good_backup" rollback-previous-good || return 1
  rollback_result=restored
  journal_transition ROLLBACK_APPLICATION restored
}

fail_after_cutover() {
  local primary="$1"
  if rollback_application; then return "$primary"; fi
  rollback_result=failed
  journal_transition ROLLBACK_APPLICATION failed >/dev/null 2>&1 || :
  return "$EXIT_ROLLBACK"
}

after_cutover_transition() {
  journal_transition "$1" "$2" || fail_after_cutover "$EXIT_JOURNAL"
}

cleanup_remote() {
  local primary="$1" cleanup=0
  trap - EXIT HUP INT TERM
  set +e
  safe_rm "${incoming:-}"; cleanup="$?"
  set -e
  if test "$primary" -ne 0; then exit "$primary"; fi
  if test "$cleanup" -ne 0; then exit "$EXIT_REMOTE"; fi
  exit 0
}

reviewed_subscription_plan_bundle() {
  local staged="$1" delta_manifest="$2" hash path extra
  local enum_seen=0 projection_seen=0 delivery_seen=0 alias_seen=0
  local tree_hash discovery expected_discovery manifest expected_manifest reviewed_previous_release
  reviewed_previous_release="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  test "$reviewed_previous_release" = "$REVIEWED_PLAN_PREVIOUS_RELEASE" || return 1
  test "$(awk 'NF { count += 1 } END { print count + 0 }' "$delta_manifest")" = 4 || return 1
  while IFS=' ' read -r hash path extra || test -n "${hash:-}"; do
    test -n "$hash" && test -n "$path" && test -z "${extra:-}" || return 1
    case "$path" in
      "$REVIEWED_PLAN_ENUM_PATH")
        test "$enum_seen" = 0 && test "$hash" = "$REVIEWED_PLAN_ENUM_SHA256" || return 1
        test "$(sha256sum "$staged/$path" | awk '{print $1}')" = "$REVIEWED_PLAN_ENUM_SHA256" || return 1
        enum_seen=1 ;;
      "$REVIEWED_PLAN_PROJECTION_PATH")
        test "$projection_seen" = 0 && test "$hash" = "$REVIEWED_PLAN_PROJECTION_SHA256" || return 1
        test "$(sha256sum "$staged/$path" | awk '{print $1}')" = "$REVIEWED_PLAN_PROJECTION_SHA256" || return 1
        projection_seen=1 ;;
      "$REVIEWED_IAP_DELIVERY_PATH")
        test "$delivery_seen" = 0 && test "$hash" = "$REVIEWED_IAP_DELIVERY_SHA256" || return 1
        test "$(sha256sum "$staged/$path" | awk '{print $1}')" = "$REVIEWED_IAP_DELIVERY_SHA256" || return 1
        delivery_seen=1 ;;
      "$REVIEWED_GOOGLE_ALIAS_PATH")
        test "$alias_seen" = 0 && test "$hash" = "$REVIEWED_GOOGLE_ALIAS_SHA256" || return 1
        test "$(sha256sum "$staged/$path" | awk '{print $1}')" = "$REVIEWED_GOOGLE_ALIAS_SHA256" || return 1
        alias_seen=1 ;;
      *) return 1 ;;
    esac
  done < "$delta_manifest"
  test "$enum_seen" = 1 && test "$projection_seen" = 1 &&
    test "$delivery_seen" = 1 && test "$alias_seen" = 1 || return 1

  discovery="$(cat "$staged/migration-delta.name-status")" || return 1
  expected_discovery="$(printf 'A\t%s\nA\t%s\nA\t%s\nA\t%s' \
    "$REVIEWED_PLAN_ENUM_PATH" "$REVIEWED_PLAN_PROJECTION_PATH" \
    "$REVIEWED_IAP_DELIVERY_PATH" "$REVIEWED_GOOGLE_ALIAS_PATH")"
  test "$discovery" = "$expected_discovery" || return 1

  manifest="$(cat "$delta_manifest")" || return 1
  expected_manifest="$(printf '%s  %s\n%s  %s\n%s  %s\n%s  %s' \
    "$REVIEWED_PLAN_ENUM_SHA256" "$REVIEWED_PLAN_ENUM_PATH" \
    "$REVIEWED_PLAN_PROJECTION_SHA256" "$REVIEWED_PLAN_PROJECTION_PATH" \
    "$REVIEWED_IAP_DELIVERY_SHA256" "$REVIEWED_IAP_DELIVERY_PATH" \
    "$REVIEWED_GOOGLE_ALIAS_SHA256" "$REVIEWED_GOOGLE_ALIAS_PATH")"
  test "$manifest" = "$expected_manifest" || return 1

  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_PLAN_MIGRATION_TREE_SHA256"
}

# Reviewed source admission only: production migration execution still needs
# separate authorization. No ledger repair, historical checksum change or backfill.
reviewed_google_lineage_delta() {
  local staged="$1" delta_manifest="$2" path tree_hash
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  test "$reviewed_previous" = "$REVIEWED_LINEAGE_PREVIOUS_RELEASE" || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta" "$staged/$REVIEWED_LINEAGE_PATH"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Byte-exact comparisons reject duplicates, omitted paths, NULs and suffixes;
  # self-consistent metadata hashes alone do not confer review eligibility.
  cmp -s "$delta_manifest" <(printf '%s  %s\n' "$REVIEWED_LINEAGE_SHA256" "$REVIEWED_LINEAGE_PATH") || return 1
  cmp -s "$discovery" <(printf 'A\t%s\n' "$REVIEWED_LINEAGE_PATH") || return 1
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_LINEAGE_MIGRATION_TREE_SHA256"
}

reviewed_f02_retention_delta() {
  local staged="$1" delta_manifest="$2" path tree_hash
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  test "$reviewed_previous" = "$REVIEWED_F02_PREVIOUS_RELEASE" || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta" "$staged/$REVIEWED_F02_LOCALE_PATH" \
    "$staged/$REVIEWED_F02_PUSH_PATH" "$staged/$REVIEWED_F02_TOMBSTONE_PATH" \
    "$staged/$REVIEWED_F02_DEVICE_NAME_PATH"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Exactly the four reviewed files, in discovery and manifest order, byte for byte.
  cmp -s "$delta_manifest" <(printf '%s  %s\n%s  %s\n%s  %s\n%s  %s\n' \
    "$REVIEWED_F02_LOCALE_SHA256" "$REVIEWED_F02_LOCALE_PATH" \
    "$REVIEWED_F02_PUSH_SHA256" "$REVIEWED_F02_PUSH_PATH" \
    "$REVIEWED_F02_TOMBSTONE_SHA256" "$REVIEWED_F02_TOMBSTONE_PATH" \
    "$REVIEWED_F02_DEVICE_NAME_SHA256" "$REVIEWED_F02_DEVICE_NAME_PATH") || return 1
  cmp -s "$discovery" <(printf 'A\t%s\nA\t%s\nA\t%s\nA\t%s\n' \
    "$REVIEWED_F02_LOCALE_PATH" "$REVIEWED_F02_PUSH_PATH" "$REVIEWED_F02_TOMBSTONE_PATH" \
    "$REVIEWED_F02_DEVICE_NAME_PATH") || return 1
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_F02_MIGRATION_TREE_SHA256"
}

reviewed_job_ux_delta() {
  local staged="$1" delta_manifest="$2" path tree_hash
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  [[ "$reviewed_previous" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta" "$staged/$REVIEWED_JOBUX_LIFECYCLE_PATH" \
    "$staged/$REVIEWED_JOBUX_APPROVAL_PATH"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Exactly the two reviewed files, in discovery and manifest order, byte for byte.
  cmp -s "$delta_manifest" <(printf '%s  %s\n%s  %s\n' \
    "$REVIEWED_JOBUX_LIFECYCLE_SHA256" "$REVIEWED_JOBUX_LIFECYCLE_PATH" \
    "$REVIEWED_JOBUX_APPROVAL_SHA256" "$REVIEWED_JOBUX_APPROVAL_PATH") || return 1
  cmp -s "$discovery" <(printf 'A\t%s\nA\t%s\n' \
    "$REVIEWED_JOBUX_LIFECYCLE_PATH" "$REVIEWED_JOBUX_APPROVAL_PATH") || return 1
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_JOBUX_MIGRATION_TREE_SHA256"
}

reviewed_tenants_policy_delta() {
  local staged="$1" delta_manifest="$2" path tree_hash
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  test "$reviewed_previous" = "$REVIEWED_TENANTS_POLICY_PREVIOUS_RELEASE" || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta" "$staged/$REVIEWED_TENANTS_POLICY_PATH"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Exactly the one reviewed file, byte for byte, as an Add.
  cmp -s "$delta_manifest" <(printf '%s  %s\n' "$REVIEWED_TENANTS_POLICY_SHA256" "$REVIEWED_TENANTS_POLICY_PATH") || return 1
  cmp -s "$discovery" <(printf 'A\t%s\n' "$REVIEWED_TENANTS_POLICY_PATH") || return 1
  test "$(sha256sum "$staged/$REVIEWED_TENANTS_POLICY_PATH" | awk '{print $1}')" = "$REVIEWED_TENANTS_POLICY_SHA256" || return 1
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_TENANTS_POLICY_MIGRATION_TREE_SHA256"
}

reviewed_connector_delta() {
  local staged="$1" delta_manifest="$2" path tree_hash
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  [[ "$reviewed_previous" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta" "$staged/$REVIEWED_CONNECTOR_PATH"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Exactly the one reviewed file, byte for byte, as an Add.
  cmp -s "$delta_manifest" <(printf '%s  %s\n' "$REVIEWED_CONNECTOR_SHA256" "$REVIEWED_CONNECTOR_PATH") || return 1
  cmp -s "$discovery" <(printf 'A\t%s\n' "$REVIEWED_CONNECTOR_PATH") || return 1
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_CONNECTOR_MIGRATION_TREE_SHA256"
}

reviewed_v023_delta() {
  local staged="$1" delta_manifest="$2" path tree_hash expected_manifest expected_discovery
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  local -a v023_paths=(
    "$REVIEWED_V023_CONNECTOR_PATH"
    "$REVIEWED_V023_MODEL_MODES_PATH"
    "$REVIEWED_V023_BENCH_STATUS_PATH"
    "$REVIEWED_V023_COMPANY_MEMBERS_PATH"
    "$REVIEWED_V023_RUN_OWNER_PATH"
    "$REVIEWED_V023_OWNER_BACKFILL_PATH"
    "$REVIEWED_V023_JOB_CHAT_PATH"
    "$REVIEWED_V023_SANDBOX_ESCAPE_PATH"
    "$REVIEWED_V023_TENANT_REPOS_PATH"
    "$REVIEWED_V023_SKILL_REGISTRY_PATH"
  )
  local -a v023_hashes=(
    "$REVIEWED_V023_CONNECTOR_SHA256"
    "$REVIEWED_V023_MODEL_MODES_SHA256"
    "$REVIEWED_V023_BENCH_STATUS_SHA256"
    "$REVIEWED_V023_COMPANY_MEMBERS_SHA256"
    "$REVIEWED_V023_RUN_OWNER_SHA256"
    "$REVIEWED_V023_OWNER_BACKFILL_SHA256"
    "$REVIEWED_V023_JOB_CHAT_SHA256"
    "$REVIEWED_V023_SANDBOX_ESCAPE_SHA256"
    "$REVIEWED_V023_TENANT_REPOS_SHA256"
    "$REVIEWED_V023_SKILL_REGISTRY_SHA256"
  )
  local index
  test "$reviewed_previous" = "$REVIEWED_V023_PREVIOUS_RELEASE" || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in "${v023_paths[@]}"; do
    test -f "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Exactly the ten reviewed files, as Adds, in path-sorted order, byte for byte.
  expected_manifest=""; expected_discovery=""
  for index in "${!v023_paths[@]}"; do
    expected_manifest+="${v023_hashes[$index]}  ${v023_paths[$index]}"$'\n'
    expected_discovery+="A"$'\t'"${v023_paths[$index]}"$'\n'
  done
  cmp -s "$delta_manifest" <(printf '%s' "$expected_manifest") || return 1
  cmp -s "$discovery" <(printf '%s' "$expected_discovery") || return 1
  for index in "${!v023_paths[@]}"; do
    test "$(sha256sum "$staged/${v023_paths[$index]}" | awk '{print $1}')" = "${v023_hashes[$index]}" || return 1
  done
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$REVIEWED_V023_MIGRATION_TREE_SHA256"
}

delta_discovery_matches_manifest() {
  local discovery="$1" manifest="$2" discovered manifested status
  discovered="$(mktemp)"; manifested="$(mktemp)"
  if ! awk -F '\t' '
    NF == 0 { next }
    NF != 2 || ($1 != "A" && $1 != "M") ||
      $2 !~ "^packages/db/prisma/migrations/[^/]+/migration[.]sql$" { exit 1 }
    { print $2 }
  ' "$discovery" | LC_ALL=C sort -u > "$discovered"; then
    rm -f "$discovered" "$manifested"; return 1
  fi
  awk 'NF { print $2 }' "$manifest" | LC_ALL=C sort -u > "$manifested" || {
    rm -f "$discovered" "$manifested"; return 1;
  }
  cmp -s "$discovered" "$manifested"; status="$?"
  rm -f "$discovered" "$manifested"
  return "$status"
}

# One reviewed package: exactly the files of its list, against its pinned previous release, inside its exact
# migration tree. Every release after v0.2.11 that needs a review is described by these three values.
reviewed_package_delta() {
  local staged="$1" delta_manifest="$2" package_previous="$3" package_manifest="$4" package_tree="$5" path tree_hash
  local discovery="$staged/migration-delta.name-status" meta="$staged/migration-delta.meta"
  local reviewed_previous="${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}"
  local reviewed_candidate="${release_commit:-${RELEASE_COMMIT:-}}"
  local reviewed_api="${api_ref:-${API_IMAGE_REF:-}}" reviewed_ui="${ui_ref:-${UI_IMAGE_REF:-}}"
  test "$reviewed_previous" = "$package_previous" || return 1
  [[ "$reviewed_candidate" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$reviewed_api" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/api@sha256:[0-9a-f]{64}$ ]] || return 1
  [[ "$reviewed_ui" =~ ^ghcr[.]io/kocakkmustafa/braavolabs/ui@sha256:[0-9a-f]{64}$ ]] || return 1
  for path in "$delta_manifest" "$discovery" "$meta"; do
    test -f "$path" && test ! -L "$path" || return 1
  done
  for path in packages packages/db packages/db/prisma packages/db/prisma/migrations; do
    test -d "$staged/$path" && test ! -L "$staged/$path" || return 1
  done
  test -z "$(find "$staged/packages/db/prisma/migrations" -type l -print -quit)" || return 1
  # Exactly the reviewed files, as Adds, in path order, byte for byte.
  cmp -s "$delta_manifest" <(printf '%s\n' "$package_manifest") || return 1
  cmp -s "$discovery" <(printf '%s\n' "$package_manifest" | awk '{print "A\t" $2}') || return 1
  while IFS= read -r path; do
    test -f "$staged/$path" && test ! -L "$staged/$path" || return 1
  done < <(printf '%s\n' "$package_manifest" | awk '{print $2}')
  cmp -s <(cd "$staged" && printf '%s\n' "$package_manifest" | awk '{print $2}' | xargs sha256sum) \
    <(printf '%s\n' "$package_manifest") || return 1
  cmp -s "$meta" <(printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$reviewed_previous" "$reviewed_candidate" "$reviewed_api" "$reviewed_ui" \
    "$(sha256sum "$discovery" | awk '{print $1}')" \
    "$(sha256sum "$delta_manifest" | awk '{print $1}')") || return 1
  tree_hash="$(cd "$staged" &&
    find packages/db/prisma/migrations -type f -name migration.sql -print0 |
      LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}')" || return 1
  test "$tree_hash" = "$package_tree"
}

# Does the delta (its hash list or its discovery list) name any file of this package list?
delta_names_package() {
  grep -Fq -f <(printf '%s\n' "$1" | awk '{print $2}') "$3" "$2/migration-delta.name-status"
}

# A reviewed package goes only into the database it was rehearsed for. Prisma's own record there must name every
# migration older than the package, then at most the first files of the package (a second try after a stop), and
# nothing else. An index that a stopped build left invalid is refused too: the second try would pass over it
# (IF NOT EXISTS). Names only, one read, before the dump and before any change. Prints fixed words, never a name.
reviewed_package_database() {
  local staged="$1" package_manifest="$2" tree applied older count
  tree="$(find "$staged/packages/db/prisma/migrations" -type f -name migration.sql | awk -F/ '{print $(NF-1)}' | LC_ALL=C sort)" || return 1
  older=$(( $(printf '%s\n' "$tree" | wc -l) - $(printf '%s\n' "$package_manifest" | wc -l) ))
  applied="$(timeout -k 10 60 docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
    -f "$compose_file" -f "$override_file" ${api_override_args[@]+"${api_override_args[@]}"} \
    exec -T postgres timeout 30 psql -X -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod \
    -c "SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
        UNION SELECT '!invalid-index' FROM pg_index WHERE NOT indisvalid" \
    </dev/null 2>/dev/null | LC_ALL=C sort -u)" || { printf 'reviewed package: refused reason=database-read\n'; return 1; }
  case "$applied" in '!invalid-index'*) printf 'reviewed package: refused reason=invalid-index\n'; return 1 ;; esac
  count="$(printf '%s\n' "$applied" | awk 'NF' | wc -l)"
  test "$count" -ge "$older" &&
    test "$applied" = "$(printf '%s\n' "$tree" | awk -v count="$count" 'NR <= count')" && return 0
  printf 'reviewed package: refused reason=database-state\n'
  return 1
}

migration_is_eligible() {
  local staged="$1" delta_manifest="$2" relative file normalized statement upper leading timed
  local timeout_set="^SET[[:space:]]+LOCAL[[:space:]]+(LOCK_TIMEOUT|STATEMENT_TIMEOUT)([[:space:]]*=[[:space:]]*|[[:space:]]+TO[[:space:]]+)'[1-9][0-9]*(MS|S|MIN)'\$"
  # Postgres units are case-sensitive: the original text must carry the lower-case unit.
  local timeout_unit="'[1-9][0-9]*(ms|s|min)'\$"
  # Words that would bring a query, row data or another table into an expand statement.
  local query_word="(^|[^A-Z0-9_])(AS|SELECT|WITH|EXECUTE|RETURNING|INSERT|MERGE|VALUES|INHERITS|PARTITION)([^A-Z0-9_]|\$)"
  local terminated=";[[:space:]]*\$"
  local default_word="(^|[^A-Z0-9_])DEFAULT([^A-Z0-9_]|\$)"
  local default_value="('([^']|'')*'(::[A-Z_][A-Z0-9_]*)?|-?[0-9]+(\\.[0-9]+)?|TRUE|FALSE|NULL|CURRENT_TIMESTAMP|CURRENT_DATE)"
  test -f "$delta_manifest" || return 1
  if reviewed_subscription_plan_bundle "$staged" "$delta_manifest"; then
    return 0
  fi
  # The v0.2.3 ten-file package is admitted only as exactly itself; if any of its
  # nine non-connector paths shows up, nothing else (reviewed or generic) may apply.
  if grep -Fq -e "$REVIEWED_V023_MODEL_MODES_PATH" -e "$REVIEWED_V023_BENCH_STATUS_PATH" \
       -e "$REVIEWED_V023_COMPANY_MEMBERS_PATH" -e "$REVIEWED_V023_RUN_OWNER_PATH" \
       -e "$REVIEWED_V023_OWNER_BACKFILL_PATH" -e "$REVIEWED_V023_JOB_CHAT_PATH" \
       -e "$REVIEWED_V023_SANDBOX_ESCAPE_PATH" -e "$REVIEWED_V023_TENANT_REPOS_PATH" \
       -e "$REVIEWED_V023_SKILL_REGISTRY_PATH" "$delta_manifest" ||
     grep -Fq -e "$REVIEWED_V023_MODEL_MODES_PATH" -e "$REVIEWED_V023_BENCH_STATUS_PATH" \
       -e "$REVIEWED_V023_COMPANY_MEMBERS_PATH" -e "$REVIEWED_V023_RUN_OWNER_PATH" \
       -e "$REVIEWED_V023_OWNER_BACKFILL_PATH" -e "$REVIEWED_V023_JOB_CHAT_PATH" \
       -e "$REVIEWED_V023_SANDBOX_ESCAPE_PATH" -e "$REVIEWED_V023_TENANT_REPOS_PATH" \
       -e "$REVIEWED_V023_SKILL_REGISTRY_PATH" "$staged/migration-delta.name-status"; then
    reviewed_v023_delta "$staged" "$delta_manifest"
    return "$?"
  fi
  # The package after v0.2.11 is admitted only as exactly itself; if any of its paths other than
  # the tenants policy (which has its own entry) shows up, nothing else may apply.
  if grep -Fq -f <(printf '%s\n' "$REVIEWED_V0212_MANIFEST" | awk -v own="$REVIEWED_TENANTS_POLICY_PATH" '$2 != own {print $2}') \
       "$delta_manifest" "$staged/migration-delta.name-status"; then
    reviewed_package_delta "$staged" "$delta_manifest" "$REVIEWED_V0212_PREVIOUS_RELEASE" \
      "$REVIEWED_V0212_MANIFEST" "$REVIEWED_V0212_MIGRATION_TREE_SHA256"
    return "$?"
  fi
  # The package after v0.2.13 is admitted only as exactly itself; if any of its paths shows up, nothing
  # else may apply.
  if delta_names_package "$REVIEWED_AFTER_V0213_MANIFEST" "$staged" "$delta_manifest"; then
    reviewed_package_delta "$staged" "$delta_manifest" "$REVIEWED_AFTER_V0213_PREVIOUS_RELEASE" \
      "$REVIEWED_AFTER_V0213_MANIFEST" "$REVIEWED_AFTER_V0213_MIGRATION_TREE_SHA256"
    return "$?"
  fi
  # The tenants delete-policy migration is admitted only as exactly itself; if its path
  # shows up, nothing else (reviewed or generic) may apply.
  if grep -Fq -e "$REVIEWED_TENANTS_POLICY_PATH" "$delta_manifest" ||
     grep -Fq -e "$REVIEWED_TENANTS_POLICY_PATH" "$staged/migration-delta.name-status"; then
    reviewed_tenants_policy_delta "$staged" "$delta_manifest"
    return "$?"
  fi
  # The connector scope/audience migration is admitted only as exactly itself; if
  # its path shows up, nothing else (reviewed or generic) may apply.
  if grep -Fq -e "$REVIEWED_CONNECTOR_PATH" "$delta_manifest" ||
     grep -Fq -e "$REVIEWED_CONNECTOR_PATH" "$staged/migration-delta.name-status"; then
    reviewed_connector_delta "$staged" "$delta_manifest"
    return "$?"
  fi
  # The job-lifecycle/approval pair is admitted only as exactly itself; if either
  # path shows up, nothing else (reviewed or generic) may apply.
  if grep -Fq -e "$REVIEWED_JOBUX_LIFECYCLE_PATH" -e "$REVIEWED_JOBUX_APPROVAL_PATH" "$delta_manifest" ||
     grep -Fq -e "$REVIEWED_JOBUX_LIFECYCLE_PATH" -e "$REVIEWED_JOBUX_APPROVAL_PATH" "$staged/migration-delta.name-status"; then
    reviewed_job_ux_delta "$staged" "$delta_manifest"
    return "$?"
  fi
  # The verified baseline admits exactly its reviewed lineage delta. A changed
  # lineage file/base must never fall through to the generic nullable-ADD rule.
  if test "${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}" = "$REVIEWED_LINEAGE_PREVIOUS_RELEASE" ||
     grep -Fq -- "$REVIEWED_LINEAGE_PATH" "$delta_manifest" ||
     grep -Fq -- "$REVIEWED_LINEAGE_PATH" "$staged/migration-delta.name-status"; then
    reviewed_google_lineage_delta "$staged" "$delta_manifest"
    return "$?"
  fi
  # The 87290e0 production baseline admits exactly its reviewed F02/retention
  # delta; any of its files under another baseline is never generic either.
  if test "${delta_previous_release:-${PREVIOUS_RELEASE_COMMIT:-}}" = "$REVIEWED_F02_PREVIOUS_RELEASE" ||
     grep -Fq -e "$REVIEWED_F02_LOCALE_PATH" -e "$REVIEWED_F02_PUSH_PATH" -e "$REVIEWED_F02_TOMBSTONE_PATH" \
       -e "$REVIEWED_F02_DEVICE_NAME_PATH" "$delta_manifest" ||
     grep -Fq -e "$REVIEWED_F02_LOCALE_PATH" -e "$REVIEWED_F02_PUSH_PATH" -e "$REVIEWED_F02_TOMBSTONE_PATH" \
       -e "$REVIEWED_F02_DEVICE_NAME_PATH" "$staged/migration-delta.name-status"; then
    reviewed_f02_retention_delta "$staged" "$delta_manifest"
    return "$?"
  fi
  while IFS= read -r relative; do
    test -n "$relative" || continue
    case "$relative" in packages/db/prisma/migrations/*/migration.sql) ;; *) return 1 ;; esac
    file="$staged/$relative"
    test -f "$file" && test ! -L "$file" || return 1
    # A NUL byte ends a line early in some awk builds: refuse it.
    tr -d '\000' < "$file" | cmp -s - "$file" || return 1
    # Strip comments the way SQL lexes them, left to right: a -- comment ends the line and
    # comment markers inside a '...' literal are literal text. Fail closed (exit 42) on
    # whatever cannot be lexed with certainty here: dollar quotes, quoted identifiers,
    # backslashes, nested or stray block markers, /* or */ inside a -- comment, and
    # ; -- /* */ inside a literal (those would change how statements are split below).
    normalized="$(awk -v q="'" '
      BEGIN { block=0; lit=0; bad=0 }
      {
        line=$0; out=""; n=length(line); i=1
        # Postgres also ends a -- comment at a bare CR; only a CRLF line end is accepted.
        if (index(substr(line,1,n-1),"\r")) { bad=1; exit }
        while (i <= n) {
          c=substr(line,i,1); d=substr(line,i,2)
          if (block) {
            if (d == "/*") { bad=1; exit }
            if (d == "*/") { block=0; out=out " "; i+=2; continue }
            i++; continue
          }
          if (lit) {
            if (c == q) {
              if (substr(line,i+1,1) == q) { out=out q q; i+=2; continue }
              lit=0; out=out c; i++; continue
            }
            if (c == ";" || c == "\\" || d == "--" || d == "/*" || d == "*/") { bad=1; exit }
            out=out c; i++; continue
          }
          if (d == "--") {
            rest=substr(line,i)
            if (index(rest,"/*") || index(rest,"*/")) { bad=1; exit }
            break
          }
          if (d == "/*") { block=1; out=out " "; i+=2; continue }
          if (d == "*/" || c == "\"" || c == "$" || c == "\\") { bad=1; exit }
          if (c == q) lit=1
          out=out c; i++
        }
        print out
      }
      END { if (bad || block || lit) exit 42 }
    ' "$file")" || return 1
    # Every statement, the last one included, must end with a ";": the file must end with one
    # (trailing whitespace allowed), so a file with an earlier ";" but an unterminated last statement is refused.
    [[ "$normalized" =~ $terminated ]] || return 1
    leading=1 timed=0
    while IFS= read -r statement; do
      statement="$(printf '%s' "$statement" | tr '\n\t' '  ' | tr -s ' ' | sed 's/^ //;s/ $//')"
      test -z "$statement" && continue
      upper="$(printf '%s' "$statement" | tr '[:lower:]' '[:upper:]')"
      # Only before any other statement of the file: a transaction-local, bounded lock/statement
      # timeout (the CI migration-safety gate requires both). SET LOCAL ends with the file's
      # implicit transaction, so it never reaches a later migration. Anywhere else it is refused.
      if test "$leading" = 1 && [[ "$upper" =~ $timeout_set ]] && [[ "$statement" =~ $timeout_unit ]]; then
        timed=1
        continue
      fi
      leading=0
      # CREATE INDEX CONCURRENTLY cannot run inside the transaction a SET LOCAL file implies.
      if test "$timed" = 1 && [[ "$upper" =~ ^CREATE[[:space:]]+INDEX[[:space:]]+CONCURRENTLY ]]; then
        return 1
      fi
      if [[ "$upper" =~ ^CREATE[[:space:]]+TABLE[[:space:]]+IF[[:space:]]+NOT[[:space:]]+EXISTS[[:space:]]+[A-Z_][A-Z0-9_]*[[:space:]]*\(.+\)$ ]]; then
        # A query or another table cannot ride along (CREATE TABLE ... AS (WITH ... DELETE ...)).
        [[ "$upper" =~ $query_word ]] && return 1
      elif [[ "$upper" =~ ^ALTER[[:space:]]+TABLE[[:space:]]+[A-Z_][A-Z0-9_]*[[:space:]]+ADD[[:space:]]+COLUMN[[:space:]]+[A-Z_][A-Z0-9_]*[[:space:]]+.+$ ]]; then
        # One action only: a comma could chain another action (", DROP COLUMN ...").
        case "$upper" in *,*) return 1 ;; esac
        [[ "$upper" =~ $query_word ]] && return 1
        printf '%s' "$upper" | grep -Eiq \
          '(^|[^[:alnum:]_])(NOT[[:space:]]+NULL|REFERENCES|PRIMARY[[:space:]]+KEY|UNIQUE|CHECK|CONSTRAINT|SMALLSERIAL|BIGSERIAL|SERIAL[248]?)([^[:alnum:]_]|$)' && return 1
        # A default runs for every existing row: only one plain constant, as the last clause.
        if [[ "$upper" =~ $default_word ]]; then
          [[ "$upper" =~ ^(.*)[[:space:]]DEFAULT[[:space:]]+$default_value$ ]] || return 1
          [[ "${BASH_REMATCH[1]}" =~ $default_word ]] && return 1
        fi
      elif [[ "$upper" =~ ^CREATE[[:space:]]+INDEX([[:space:]]+CONCURRENTLY)?[[:space:]]+IF[[:space:]]+NOT[[:space:]]+EXISTS[[:space:]]+[A-Z_][A-Z0-9_]*[[:space:]]+ON[[:space:]]+[A-Z_][A-Z0-9_]*[[:space:]]*\(.+\)$ ]]; then
        [[ "$upper" =~ $query_word ]] && return 1
      else
        return 1
      fi
    done < <(printf '%s\n' "$normalized" | awk 'BEGIN{RS=";"}{gsub(/[\r\n]+/," "); print}')
  done < <(awk '{print $2}' "$delta_manifest")
  return 0
}

verify_manifest_membership() {
  local root="$1" manifest expected actual status
  manifest="$root/release-inputs.sha256"
  test -f "$manifest" && test ! -L "$manifest" || return 1
  (cd "$root" && sha256sum -c release-inputs.sha256) || return 1
  expected="$(mktemp)"; actual="$(mktemp)"
  awk '{print $2}' "$manifest" | LC_ALL=C sort -u > "$expected" || return 1
  (cd "$root" && find . -type f ! -name release-inputs.sha256 -print | sed 's#^./##' | LC_ALL=C sort -u) > "$actual" || return 1
  cmp -s "$expected" "$actual"; status="$?"
  rm -f "$expected" "$actual"
  return "$status"
}

verify_delta_contract() {
  local staged="$1" meta manifest discovery
  meta="$staged/migration-delta.meta"
  manifest="$staged/migration-delta.sha256"
  discovery="$staged/migration-delta.name-status"
  test -f "$meta" && test -f "$manifest" && test -f "$discovery" || return 1
  grep -Fx "previousRelease=$delta_previous_release" "$meta" >/dev/null || return 1
  grep -Fx "candidateRelease=$release_commit" "$meta" >/dev/null || return 1
  grep -Fx "api=$api_ref" "$meta" >/dev/null || return 1
  grep -Fx "ui=$ui_ref" "$meta" >/dev/null || return 1
  grep -Fx "discoverySha256=$(sha256sum "$discovery" | awk '{print $1}')" "$meta" >/dev/null || return 1
  grep -Fx "deltaSha256=$(sha256sum "$manifest" | awk '{print $1}')" "$meta" >/dev/null || return 1
  delta_discovery_matches_manifest "$discovery" "$manifest" || return 1
  while IFS= read -r path; do
    case "$path" in packages/db/prisma/migrations/*/migration.sql) ;; *) return 1 ;; esac
  done < <(awk '{print $2}' "$manifest")
  if test -s "$manifest"; then (cd "$staged" && sha256sum -c migration-delta.sha256) || return 1; fi
}

json_field() {
  local field="$1" file="$2"
  sed -n "s/.*\"$field\":\"\([^\"]*\)\".*/\1/p" "$file"
}

load_previous_good() {
  local source="${1:-$previous_good}"
  test -f "$source" && test ! -L "$source" || return 1
  previous_release="$(json_field release "$source")"
  previous_base_release="$(json_field previousRelease "$source")"
  previous_tuple="$(json_field tuple "$source")"
  previous_api="$(json_field api "$source")"
  previous_ui="$(json_field ui "$source")"
  previous_delta_sha="$(json_field migrationDeltaSha256 "$source")"
  test "$(json_field result "$source")" = success || return 1
  [[ "$previous_release" =~ ^[0-9a-f]{40}$ ]] || return 1
  [[ "$previous_base_release" =~ ^[0-9a-f]{40}$ ]] || return 1
  test -n "$previous_tuple" && [[ "$previous_delta_sha" =~ ^[0-9a-f]{64}$ ]] || return 1
  is_digest_ref "$previous_api" && is_digest_ref "$previous_ui" || return 1
  docker image inspect "$previous_api" "$previous_ui" >/dev/null || return 1
}

write_previous_good() {
  local source="$release_root/previous-good.next.$$" delta_sha
  delta_sha="$(sha256sum "$staged_root/migration-delta.sha256" | awk '{print $1}')"
  printf '{"schema":1,"release":"%s","previousRelease":"%s","tuple":"%s","api":"%s","ui":"%s","migrationDeltaSha256":"%s","result":"success"}\n' \
    "$release_commit" "$previous_release" "$release_tuple" "$api_ref" "$ui_ref" "$delta_sha" > "$source" || return 1
  atomic_file "$previous_good" "$source" commit-release-success || { safe_rm "$source"; return 1; }
  safe_rm "$source"
}

verify_candidate_previous_good() {
  local delta_sha
  test -f "$previous_good" && test ! -L "$previous_good" || return 1
  delta_sha="$(sha256sum "$staged_root/migration-delta.sha256" | awk '{print $1}')"
  test "$(json_field release "$previous_good")" = "$release_commit" &&
  test "$(json_field previousRelease "$previous_good")" = "$previous_release" &&
  test "$(json_field tuple "$previous_good")" = "$release_tuple" &&
  test "$(json_field api "$previous_good")" = "$api_ref" &&
  test "$(json_field ui "$previous_good")" = "$ui_ref" &&
  test "$(json_field migrationDeltaSha256 "$previous_good")" = "$delta_sha" &&
  test "$(json_field result "$previous_good")" = success
}

journal_identity_matches_candidate() {
  test "$recorded_release" = "$release_commit" &&
  test "$recorded_tuple" = "$release_tuple" &&
  test "$recorded_api" = "$api_ref" &&
  test "$recorded_ui" = "$ui_ref"
}

restore_previous_good_authority() {
  test -f "$previous_good_backup" && test ! -L "$previous_good_backup" || return 1
  atomic_file "$previous_good" "$previous_good_backup" restart-restore-previous-good || return 1
  load_previous_good "$previous_good"
}

cutover_active=0
signal_status=66

signal_remote() {
  local status="$signal_status"
  trap - HUP INT TERM
  if test "$cutover_active" = 1; then
    fail_after_cutover "$status"
    status="$?"
  fi
  exit "$status"
}

verify_candidate_running() {
  test "$(resolve_running_ref aicos-api ghcr.io/kocakkmustafa/braavolabs/api)" = "$api_ref" &&
  test "$(resolve_running_ref aicos-ui ghcr.io/kocakkmustafa/braavolabs/ui)" = "$ui_ref" || return 1
  # The worker runs the API image: it must be exactly the API digest of this release.
  if test "${worker_mode:-off}" = on; then
    test "$(resolve_running_ref aicos-worker ghcr.io/kocakkmustafa/braavolabs/api)" = "$api_ref" || return 1
  fi
}

# As `aicos_owner` a data change finds no rows unless the address declares system scope, and still counts as applied
# (packages/db/docs/rls-phase2.md, "The owner's connection"): refused here, before the first statement.
run_candidate_migration() {
  compose run --rm --no-deps api sh -eu -c \
    'test -n "${MIGRATE_DATABASE_URL:-}"; case "$MIGRATE_DATABASE_URL" in *options=-c%20app.system_scope%3Don*) ;; *://aicos_owner[:@]*) echo "migration address of aicos_owner without app.system_scope" >&2; exit 64 ;; esac; export DATABASE_URL="$MIGRATE_DATABASE_URL"; cd /app/packages/db; exec npx prisma migrate deploy'
}

# Mandatory pre-migration logical backup (BRA-123). The dump lives under
# $app_root/predeploy-backups (mutable state, outside the sealed release input).
# Output is limited to fixed words, whole MiB (rounded down) and sha256; never a
# path, file name, connection string or command output. Every failure prints ONE
# line: `predeploy backup: failed reason=<dir|disk|dump|timeout|gzip|size|move|digest>`.
#
# Only plain files whose name matches EXACTLY
#   predeploy-<40 hex>-<YYYYMMDDTHHMMSSZ>.sql.gz   (and its .part.<digits> form)
# are ever read, counted or deleted; nothing else in the directory is touched.
#
# Argument "resume" (release already cut over; its migration was applied by the
# earlier run): NO new dump is taken and a backup problem can never fail the
# deploy or roll back. A verified backup of this release is reported if present.
# Fresh path: a NEW dump is ALWAYS taken (never reused, whatever the age of an
# earlier one) after a free-space check. Retention keeps the newest three plus
# the OLDEST verified dump of this release, the true "pre-migration" one (later
# dumps of the same release may contain a half-applied migration). A later
# release's deploy can delete it (protection covers only the release being deployed).

# Prints "<stamp> <name>" for each exact-pattern plain file ($1 = commit filter,
# $2 = max age in minutes; both optional). Needs $dir.
backup_candidates() {
  local commit="${1:-}" maxmin="${2:-}" file base
  { if test -n "$maxmin"; then
      find "$dir" -maxdepth 1 -type f -name 'predeploy-*.sql.gz' -mmin "-$maxmin" -print0
    else
      find "$dir" -maxdepth 1 -type f -name 'predeploy-*.sql.gz' -print0
    fi; } 2>/dev/null | while IFS= read -r -d '' file; do
    base="${file##*/}"
    [[ "$base" =~ ^predeploy-([0-9a-f]{40})-([0-9]{8}T[0-9]{6}Z)\.sql\.gz$ ]] || continue
    test -z "$commit" || test "${BASH_REMATCH[1]}" = "$commit" || continue
    printf '%s %s\n' "${BASH_REMATCH[2]}" "$base"
  done || :
}

# Sets reuse_size / reuse_digest / reuse_path from the newest verified backup of
# this release ($1 = max age in minutes, empty = any age; $2 = "oldest" picks the
# oldest verified one instead of the newest).
find_verified_backup() {
  local list line path size digest order=-r
  test "${2:-}" != oldest || order=''
  # shellcheck disable=SC2086
  list="$(backup_candidates "$release_commit" "${1:-}" | sort $order || :)"
  test -n "$list" || return 1
  while IFS= read -r line; do
    path="$dir/${line#* }"
    if test -f "$path" && ! test -L "$path" && gzip -t "$path" 2>/dev/null; then
      size="$(wc -c 2>/dev/null < "$path" | tr -d ' ')"
      digest="$(sha256sum "$path" 2>/dev/null | awk '{print $1}')"
      if [[ "$size" =~ ^[0-9]+$ ]] && test "$size" -gt 1024 && [[ "$digest" =~ ^[0-9a-f]{64}$ ]]; then
        reuse_size="$size"; reuse_digest="$digest"; reuse_path="$path"
        return 0
      fi
    fi
  done <<< "$list"
  return 1
}

# Keep the newest three exact-pattern backups, plus ($1 = the dump taken in this
# run) and the OLDEST verified dump of this release (a corrupt oldest one is not
# protected; the next verified one is). Normally at most four files remain; if the
# server clock went backwards, five (disk space only, no data loss). Drops
# exact-pattern .part leftovers older than a day. Never blocks.
backup_retention() {
  local protect="${1:-}" oldest='' list line path kept=0 file base
  if find_verified_backup '' oldest; then oldest="$reuse_path"; fi
  list="$(backup_candidates | sort -r || :)"
  if test -n "$list"; then
    while IFS= read -r line; do
      kept=$((kept + 1))
      test "$kept" -gt 3 || continue
      path="$dir/${line#* }"
      test "$path" != "$protect" || continue
      test -z "$oldest" || test "$path" != "$oldest" || continue
      rm -f -- "$path" 2>/dev/null || :
    done <<< "$list"
  fi
  find "$dir" -maxdepth 1 -type f -name 'predeploy-*.sql.gz.part.*' -mtime +1 -print0 2>/dev/null |
    while IFS= read -r -d '' file; do
      base="${file##*/}"
      [[ "$base" =~ ^predeploy-[0-9a-f]{40}-[0-9]{8}T[0-9]{6}Z\.sql\.gz\.part\.[0-9]+$ ]] || continue
      rm -f -- "$file" 2>/dev/null || :
    done || :
}

predeploy_backup() {
  local mode="${1:-new}" dir="$app_root/predeploy-backups" stamp final part size digest prev_umask
  local reuse_size='' reuse_digest='' reuse_path='' first_of_release=yes newest newest_size free_kib need_kib reason rcs=()
  prev_umask="$(umask)"
  umask 077
  if test "$mode" = resume; then
    if test -d "$dir" && ! test -L "$dir" && find_verified_backup ''; then
      printf 'predeploy backup: size_mib=%s sha256=%s reused=yes\n' "$((reuse_size / 1048576))" "$reuse_digest"
    else
      printf 'predeploy backup: none (resume)\n'
    fi
    umask "$prev_umask"
    return 0
  fi
  if test -L "$dir" || ! install -d -m 0700 "$dir" 2>/dev/null; then
    umask "$prev_umask"; printf 'predeploy backup: failed reason=dir\n'; return 1
  fi
  # Fresh path never reuses: note only whether this release already has a
  # verified backup (decided before the new dump exists).
  if find_verified_backup ''; then first_of_release=no; fi
  # Free-space check (backup directory's file system): at least 1 GiB and three
  # times the newest existing backup; otherwise no dump is attempted.
  newest_size=0
  newest="$(backup_candidates | sort -r | head -n 1 || :)"
  if test -n "$newest"; then
    newest_size="$(wc -c 2>/dev/null < "$dir/${newest#* }" | tr -d ' ')"
    [[ "$newest_size" =~ ^[0-9]+$ ]] || newest_size=0
  fi
  need_kib=$(( (newest_size * 3 + 1023) / 1024 ))
  test "$need_kib" -ge 1048576 || need_kib=1048576
  free_kib="$(df -Pk "$dir" 2>/dev/null | awk 'NR==2 {print $4}' || :)"
  if ! [[ "$free_kib" =~ ^[0-9]+$ ]] || test "$free_kib" -lt "$need_kib"; then
    umask "$prev_umask"; printf 'predeploy backup: failed reason=disk\n'; return 1
  fi
  stamp="$(date -u '+%Y%m%dT%H%M%SZ')"
  final="$dir/predeploy-${release_commit}-${stamp}.sql.gz"
  part="${final}.part.$$"
  # Two time limits: `timeout 600` inside the postgres container, and an outer
  # `timeout -k 10 660` so a hung docker client cannot hold the deploy lock.
  reason=''
  timeout -k 10 660 docker compose -p "$COMPOSE_PROJECT" --env-file "$env_file" \
    -f "$compose_file" -f "$override_file" ${api_override_args[@]+"${api_override_args[@]}"} \
    exec -T postgres timeout 600 pg_dump --no-owner --no-acl -U aicos -d aicos_prod </dev/null 2>/dev/null |
    gzip 2>/dev/null > "$part" 2>/dev/null || { rcs=("${PIPESTATUS[@]}"); reason=dump; }
  if test -n "$reason"; then
    case "${rcs[0]:-0}" in
      124|137) reason=timeout ;;
      0|141) reason=gzip ;;
    esac
    rm -f -- "$part" 2>/dev/null || :
    umask "$prev_umask"; printf 'predeploy backup: failed reason=%s\n' "$reason"; return 1
  fi
  if ! gzip -t "$part" 2>/dev/null; then
    rm -f -- "$part" 2>/dev/null || :
    umask "$prev_umask"; printf 'predeploy backup: failed reason=gzip\n'; return 1
  fi
  size="$(wc -c 2>/dev/null < "$part" | tr -d ' ')"
  if ! { [[ "$size" =~ ^[0-9]+$ ]] && test "$size" -gt 1024; }; then
    rm -f -- "$part" 2>/dev/null || :
    umask "$prev_umask"; printf 'predeploy backup: failed reason=size\n'; return 1
  fi
  if ! mv -f -- "$part" "$final" 2>/dev/null; then
    rm -f -- "$part" 2>/dev/null || :
    umask "$prev_umask"; printf 'predeploy backup: failed reason=move\n'; return 1
  fi
  digest="$(sha256sum "$final" 2>/dev/null | awk '{print $1}')"
  if ! [[ "$digest" =~ ^[0-9a-f]{64}$ ]]; then
    rm -f -- "$final" 2>/dev/null || :
    umask "$prev_umask"; printf 'predeploy backup: failed reason=digest\n'; return 1
  fi
  printf 'predeploy backup: size_mib=%s sha256=%s first_of_release=%s\n' "$((size / 1048576))" "$digest" "$first_of_release"
  backup_retention "$final"
  umask "$prev_umask"
  return 0
}

remote_main() {
  release_commit="$1"; api_ref="$2"; ui_ref="$3"; app_root="$4"; incoming="$5"
  test "$app_root" = /opt/braavolabs || test "${DEPLOY_HERMETIC_TEST:-0}" = 1 || exit "$EXIT_INPUT"
  [[ "$release_commit" =~ ^[0-9a-f]{40}$ ]] || exit "$EXIT_INPUT"
  is_digest_ref "$api_ref" && is_digest_ref "$ui_ref" || exit "$EXIT_INPUT"
  case "$incoming" in "$app_root/incoming/$release_commit."[0-9]*) ;; *) exit "$EXIT_INPUT" ;; esac
  release_root="$app_root/releases/$release_commit"
  staged_root="$release_root/input"
  compose_file="$staged_root/ENV/compose.prod.yaml"
  migrations_root="$staged_root/packages/db/prisma/migrations"
  env_file="$app_root/app/.env"
  override_file="$release_root/compose.digest-override.yaml"
  journal_dir="$release_root/transitions"
  journal="$release_root/release.json"
  previous_good="$app_root/releases/previous-good.json"
  previous_good_backup="$release_root/previous-good.before.json"
  transition_seq=0; cutover_active=0; signal_status="$EXIT_REMOTE"
  previous_release=''; previous_base_release=''; delta_previous_release=''
  previous_tuple=''; previous_delta_sha=''
  previous_api=''; previous_ui=''; previous_api_container=''; previous_ui_container=''
  migration_result=not-run; cutover_result=not-run; health_result=not-run
  backup_result=not-run; rollback_result=not-run
  trap 'cleanup_remote "$?"' EXIT
  trap signal_remote HUP INT TERM
  exec 9>"$app_root/deploy.lock"
  flock -n 9 || exit "$EXIT_LOCK"
  test -f "$env_file" || exit "$EXIT_REMOTE"
  previous_worker=''; previous_worker_container=''; health_worker=0; worker_stale=0
  api_override_files=(); api_override_args=()
  resolve_worker_mode || exit "$EXIT_REMOTE"
  if test "$worker_mode" = on; then health_worker=1; fi
  install -d -m 0700 "$release_root" "$journal_dir"
  durable_candidate_seen=0
  if test -f "$previous_good" && test "$(json_field release "$previous_good")" = "$release_commit"; then
    durable_candidate_seen=1
    load_previous_good "$previous_good_backup" || exit "$EXIT_ROLLBACK"
  elif ! load_previous_good "$previous_good"; then
    restore_previous_good_authority || exit "$EXIT_ROLLBACK"
  fi
  delta_previous_release="$previous_release"
  if test ! -f "$previous_good_backup"; then
    atomic_file "$previous_good_backup" "$previous_good" capture-previous-good || exit "$EXIT_JOURNAL"
  else
    load_previous_good "$previous_good_backup" || exit "$EXIT_ROLLBACK"
  fi
  test -d "$incoming" && test -f "$incoming/release-inputs.sha256" || exit "$EXIT_REMOTE"
  verify_manifest_membership "$incoming" || exit "$EXIT_IMAGE"
  verify_delta_contract "$incoming" || exit "$EXIT_MIGRATION"

  if test -d "$staged_root"; then
    cmp -s "$incoming/release-inputs.sha256" "$staged_root/release-inputs.sha256" || exit "$EXIT_IMAGE"
    verify_manifest_membership "$staged_root" || exit "$EXIT_IMAGE"
    verify_delta_contract "$staged_root" || exit "$EXIT_MIGRATION"
    safe_rm "$incoming" || exit "$EXIT_REMOTE"
  else
    mv -- "$incoming" "$staged_root" || exit "$EXIT_REMOTE"
    verify_manifest_membership "$staged_root" || exit "$EXIT_IMAGE"
    verify_delta_contract "$staged_root" || exit "$EXIT_MIGRATION"
  fi
  incoming="$app_root/incoming/.consumed-$release_commit-$$"
  release_tuple="$(sha256sum "$staged_root/release-inputs.sha256" "$staged_root/migration-delta.sha256" | awk -v r="$release_commit" -v a="$api_ref" -v u="$ui_ref" 'BEGIN{s=r"|"a"|"u} {s=s"|"$1} END{print s}')"

  active_api="$(resolve_running_ref aicos-api ghcr.io/kocakkmustafa/braavolabs/api)" || exit "$EXIT_REMOTE"
  active_ui="$(resolve_running_ref aicos-ui ghcr.io/kocakkmustafa/braavolabs/ui)" || exit "$EXIT_REMOTE"
  previous_api_container="$(docker inspect --format '{{.Id}}' aicos-api)" || exit "$EXIT_REMOTE"
  previous_ui_container="$(docker inspect --format '{{.Id}}' aicos-ui)" || exit "$EXIT_REMOTE"
  is_digest_ref "$active_api" && is_digest_ref "$active_ui" || exit "$EXIT_ROLLBACK"
  verify_compose_identity || exit "$EXIT_REMOTE"
  printf 'deploy-platform: api_compose_files=%s\n' "$((2 + ${#api_override_files[@]}))"
  if test "$worker_mode" = on; then
    # What the worker runs now (empty when there is no worker container yet): the rollback target.
    if previous_worker_container="$(docker inspect --format '{{.Id}}' aicos-worker 2>/dev/null)"; then
      verify_worker_labels || exit "$EXIT_REMOTE"
      previous_worker="$(resolve_running_ref aicos-worker ghcr.io/kocakkmustafa/braavolabs/api)" || exit "$EXIT_REMOTE"
      is_digest_ref "$previous_worker" || exit "$EXIT_REMOTE"
    else
      previous_worker_container=''
    fi
  elif docker inspect --format '{{.Id}}' aicos-worker >/dev/null 2>&1; then
    # Switch turned off again after a deploy with it on: that worker (old image) would keep consuming
    # next to an API that consumes the queue again. It is stopped and removed in the cutover step,
    # right before the API comes up, so a failing migration leaves the working topology untouched.
    verify_worker_labels || exit "$EXIT_REMOTE"
    worker_stale=1
  fi

  recorded_release=''; recorded_tuple=''; recorded_api=''; recorded_ui=''
  recorded_result=''; recorded_state=''; resume_candidate=0
  if test -f "$journal"; then
    recorded_release="$(json_field release "$journal")"
    recorded_tuple="$(json_field tuple "$journal")"
    recorded_api="$(json_field api "$journal")"
    recorded_ui="$(json_field ui "$journal")"
    recorded_result="$(json_field result "$journal")"
    recorded_state="$(json_field state "$journal")"
    test -z "$recorded_tuple" || test "$recorded_tuple" = "$release_tuple" || exit "$EXIT_IMAGE"
    if test "$recorded_state" = COMMIT_RELEASE &&
       { test "$recorded_result" = pending || test "$recorded_result" = success; }; then
      journal_identity_matches_candidate || exit "$EXIT_IMAGE"
    fi
    if test "$worker_mode" = on && grep -q '"previousWorker":"' "$journal"; then
      # This release already recorded the worker it replaced: that record, not the (possibly
      # already replaced) live container, is the rollback target.
      previous_worker="$(json_field previousWorker "$journal")"
      previous_worker_container="$(json_field previousWorkerContainer "$journal")"
      test -z "$previous_worker" || is_digest_ref "$previous_worker" || exit "$EXIT_REMOTE"
    fi
  fi

  if ! { test "$active_api" = "$previous_api" && test "$active_ui" = "$previous_ui"; }; then
    if test "$active_api" = "$api_ref" && test "$active_ui" = "$ui_ref" && \
       journal_identity_matches_candidate && test "$recorded_state" = COMMIT_RELEASE && \
       { test "$recorded_result" = pending || test "$recorded_result" = success; }; then
      resume_candidate=1
      cutover_active=1
    else
      cutover_active=1
      rollback_application || exit "$EXIT_ROLLBACK"
      cutover_active=0
      exit "$EXIT_REMOTE"
    fi
  fi
  if test "$resume_candidate" = 0 && test "$recorded_state" = COMMIT_RELEASE && \
     test "$recorded_result" = success && journal_identity_matches_candidate; then
    exit "$EXIT_IMAGE"
  fi

  verify_pulled_ref "$api_ref" && verify_pulled_ref "$ui_ref" || exit "$EXIT_IMAGE"
  if test "$worker_mode" = on; then
    # The worker runs the API image: one digest, verified above like the api's.
    is_digest_ref "$api_ref" || exit "$EXIT_IMAGE"
    write_override "$api_ref" "$ui_ref" "$override_file" "$api_ref" || exit "$EXIT_JOURNAL"
    verify_worker_topology || exit "$EXIT_REMOTE"
  else
    write_override "$api_ref" "$ui_ref" "$override_file" || exit "$EXIT_JOURNAL"
  fi
  # Resume path: the candidate is already cut over and running; a pull failure or
  # abort must not roll back a healthy candidate, so nothing is pre-pulled here.
  if test "$resume_candidate" = 0; then
    prepull_missing_images || exit "$EXIT_IMAGE"
  fi
  migration_is_eligible "$staged_root" "$staged_root/migration-delta.sha256" || {
    migration_result=manual-review-required
    journal_transition MIGRATE_CANDIDATE rejected || exit "$EXIT_JOURNAL"
    exit "$EXIT_MIGRATION"
  }

  if test "$resume_candidate" = 1; then
    verify_candidate_running || { fail_after_cutover "$EXIT_IMAGE"; exit "$?"; }
    # Resume: the migration was already applied; no new dump, and a missing
    # backup never fails or rolls back this release (always returns 0).
    predeploy_backup resume
    migration_result=pending
    run_candidate_migration || { fail_after_cutover "$EXIT_MIGRATION"; exit "$?"; }
    migration_result=no-op
    verify_health || { fail_after_cutover "$EXIT_HEALTH_ROLLED_BACK"; exit "$?"; }
    if test "$recorded_result" = success && verify_candidate_previous_good; then
      cutover_active=0
      exit 0
    fi
    if test "$recorded_result" != pending; then
      after_cutover_transition COMMIT_RELEASE pending || exit "$?"
    fi
    write_previous_good || { fail_after_cutover "$EXIT_JOURNAL"; exit "$?"; }
    verify_candidate_previous_good || { fail_after_cutover "$EXIT_JOURNAL"; exit "$?"; }
    after_cutover_transition COMMIT_RELEASE success || exit "$?"
    cutover_active=0
    exit 0
  fi

  if delta_names_package "$REVIEWED_AFTER_V0213_MANIFEST" "$staged_root" "$staged_root/migration-delta.sha256"; then
    reviewed_package_database "$staged_root" "$REVIEWED_AFTER_V0213_MANIFEST" || {
      migration_result=database-not-expected
      journal_transition MIGRATE_CANDIDATE rejected || exit "$EXIT_JOURNAL"
      exit "$EXIT_MIGRATION"
    }
  fi
  journal_transition CAPTURE_PREVIOUS complete || exit "$EXIT_JOURNAL"
  journal_transition STAGE_RELEASE complete || exit "$EXIT_JOURNAL"
  predeploy_backup || {
    migration_result=backup-failed
    journal_transition MIGRATE_CANDIDATE rejected || exit "$EXIT_JOURNAL"
    exit "$EXIT_BACKUP"
  }
  migration_result=pending
  journal_transition MIGRATE_CANDIDATE pending || exit "$EXIT_JOURNAL"
  run_candidate_migration || {
    migration_result=failed
    journal_transition MIGRATE_CANDIDATE failed || exit "$EXIT_JOURNAL"
    exit "$EXIT_MIGRATION"
  }
  migration_result=complete
  journal_transition MIGRATE_CANDIDATE complete || exit "$EXIT_JOURNAL"
  cutover_result=pending
  journal_transition CUTOVER pending || exit "$EXIT_JOURNAL"
  cutover_active=1
  if test "$worker_stale" = 1; then
    compose --profile worker rm -sf worker || { fail_after_cutover "$EXIT_CUTOVER"; exit "$?"; }
  fi
  if test "$worker_mode" = on; then
    compose up -d --no-deps api ui worker || { fail_after_cutover "$EXIT_CUTOVER"; exit "$?"; }
  else
    compose up -d --no-deps api ui || { fail_after_cutover "$EXIT_CUTOVER"; exit "$?"; }
  fi
  cutover_result=complete
  after_cutover_transition CUTOVER complete || exit "$?"
  backup_result=pending
  start_backup_services || { fail_after_cutover "$EXIT_CUTOVER"; exit "$?"; }
  backup_result=running
  after_cutover_transition VERIFY_TARGET pending || exit "$?"
  verify_health || { health_result=failed; fail_after_cutover "$EXIT_HEALTH_ROLLED_BACK"; exit "$?"; }
  verify_candidate_running || { health_result=failed; fail_after_cutover "$EXIT_HEALTH_ROLLED_BACK"; exit "$?"; }
  health_result=healthy
  after_cutover_transition VERIFY_TARGET complete || exit "$?"
  after_cutover_transition COMMIT_RELEASE pending || exit "$?"
  write_previous_good || { fail_after_cutover "$EXIT_JOURNAL"; exit "$?"; }
  verify_candidate_previous_good || { fail_after_cutover "$EXIT_JOURNAL"; exit "$?"; }
  after_cutover_transition COMMIT_RELEASE success || exit "$?"
  cutover_active=0
}

# The look before a deploy (row api_override of the read-only probe, mode deploy-look), run ON the server as
# root: `sudo bash -s -- --look-api-override /opt/braavolabs`. It calls the same functions as remote_main, in
# the same order, up to and including verify_compose_identity (with every check of a host override and the
# render), and changes nothing: no lock file, no release folder, no journal, no pull, no container. Prints
# exactly one line: go-on, or stop and the fixed words of the checks that stop it (never a path, a value or a
# message of docker): every refusal of a host override, then the step at which the look itself could not go on.
# Not covered: what depends on the candidate
# itself (its inputs, images, migrations), the deploy lock and the labels of a separate worker container.
# It answers for a new commit; for the retry of a release that stopped halfway through its commit it says stop.
look_api_override() {
  look_mode=1
  app_root="$1"
  look_check app-root
  test "$app_root" = /opt/braavolabs || test "${DEPLOY_HERMETIC_TEST:-0}" = 1 || return 1
  release_commit=''; api_ref=''; ui_ref=''
  env_file="$app_root/app/.env"; previous_good="$app_root/releases/previous-good.json"
  api_override_files=(); api_override_args=()
  look_check env-file
  test -f "$env_file" || return 1
  look_check worker-mode
  resolve_worker_mode || return 1
  look_check previous-good
  load_previous_good "$previous_good" || return 1
  look_check live-images
  active_api="$(resolve_running_ref aicos-api ghcr.io/kocakkmustafa/braavolabs/api)" || return 1
  active_ui="$(resolve_running_ref aicos-ui ghcr.io/kocakkmustafa/braavolabs/ui)" || return 1
  is_digest_ref "$active_api" && is_digest_ref "$active_ui" || return 1
  look_check identity
  verify_compose_identity || return 1
  look_check previous-images
  test "$active_api" = "$previous_api" && test "$active_ui" = "$previous_ui" || return 1
  test "$look_refused" = 0 || return 3
}

file_mode() {
  local mode
  if mode="$(stat -c '%a' "$1" 2>/dev/null)"; then
    printf '%s\n' "$mode"
    return 0
  fi
  stat -f '%Lp' "$1"
}
host_token() { if test "$DEPLOY_PORT" = 22; then printf '%s\n' "$DEPLOY_HOST"; else printf '[%s]:%s\n' "$DEPLOY_HOST" "$DEPLOY_PORT"; fi; }

validate_inputs() {
  local name
  for name in DEPLOY_HOST DEPLOY_USER SSH_IDENTITY_FILE SSH_KNOWN_HOSTS_FILE \
    SSH_HOST_KEY_SHA256 PREVIOUS_RELEASE_COMMIT RELEASE_COMMIT API_IMAGE_REF UI_IMAGE_REF REMOTE_APP_ROOT; do require_value "$name"; done
  DEPLOY_PORT="${DEPLOY_PORT:-22}"
  [[ "$DEPLOY_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || die "$EXIT_INPUT" 'invalid deploy host'
  [[ "$DEPLOY_PORT" =~ ^[0-9]+$ ]] && ((DEPLOY_PORT >= 1 && DEPLOY_PORT <= 65535)) || die "$EXIT_INPUT" 'invalid deploy port'
  [[ "$DEPLOY_USER" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]] || die "$EXIT_INPUT" 'invalid deploy user'
  [[ "$PREVIOUS_RELEASE_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "$EXIT_INPUT" 'invalid previous release commit'
  [[ "$RELEASE_COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "$EXIT_INPUT" 'invalid release commit'
  is_digest_ref "$API_IMAGE_REF" && is_digest_ref "$UI_IMAGE_REF" || die "$EXIT_INPUT" 'invalid image digest'
  test "$REMOTE_APP_ROOT" = /opt/braavolabs || die "$EXIT_INPUT" 'unsafe remote root'
  test -f "$SSH_IDENTITY_FILE" && test ! -L "$SSH_IDENTITY_FILE" || die "$EXIT_INPUT" 'identity must be regular non-symlink'
  test "$(file_mode "$SSH_IDENTITY_FILE")" = 600 || die "$EXIT_INPUT" 'identity mode must be 0600'
  test -f "$SSH_KNOWN_HOSTS_FILE" && test ! -L "$SSH_KNOWN_HOSTS_FILE" || die "$EXIT_HOST" 'known_hosts must be regular non-symlink'
  test "$(file_mode "$SSH_KNOWN_HOSTS_FILE")" = 600 || die "$EXIT_HOST" 'known_hosts mode must be 0600'
}

validate_host_identity() {
  local expected_token hosts key_type key_data extra fingerprint count=0 approved=0
  local seen='|' expected expected_seen='|' old_ifs="$IFS" expected_count=0
  expected_token="$(host_token)"; IFS=','
  for expected in $SSH_HOST_KEY_SHA256; do
    [[ "$expected" =~ ^SHA256:[A-Za-z0-9+/]{43}=?$ ]] || die "$EXIT_HOST" 'invalid expected fingerprint'
    case "$expected_seen" in *"|$expected|"*) die "$EXIT_HOST" 'duplicate expected fingerprint' ;; esac
    expected_seen="${expected_seen}${expected}|"
    expected_count=$((expected_count + 1))
  done
  IFS="$old_ifs"
  test "$expected_count" -ge 1 && test "$expected_count" -le 2 || die "$EXIT_HOST" 'invalid rotation set'
  while IFS=' ' read -r hosts key_type key_data extra || test -n "${hosts:-}"; do
    test -n "${hosts:-}" && test -z "${extra:-}" || die "$EXIT_HOST" 'blank or malformed known_hosts line'
    case "$hosts" in \#*|@*|'|'*|*'*'*|*'?'*|*','*) die "$EXIT_HOST" 'unsupported known_hosts line' ;; esac
    test "$hosts" = "$expected_token" || die "$EXIT_HOST" 'unexpected known_hosts host'
    test "$key_type" = ssh-ed25519 || die "$EXIT_HOST" 'unsupported host key type'
    [[ "$key_data" =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || die "$EXIT_HOST" 'malformed host key data'
    fingerprint="$(printf '%s %s\n' "$key_type" "$key_data" | ssh-keygen -lf - -E sha256 | awk '
      NF == 0 { next }
      { records++ }
      records != 1 || $1 !~ /^[0-9]+$/ || $2 !~ /^SHA256:[A-Za-z0-9+\/]+=?$/ || $NF != "(ED25519)" { invalid=1 }
      records == 1 { value=$2 }
      END { if (records == 1 && !invalid) print value }
    ')"
    test -n "$fingerprint" || die "$EXIT_HOST" 'fingerprint unavailable'
    case "$seen" in *"|$fingerprint|"*) die "$EXIT_HOST" 'duplicate host key' ;; esac
    seen="${seen}${fingerprint}|"
    case ",$SSH_HOST_KEY_SHA256," in *",$fingerprint,"*) approved=$((approved + 1)) ;; *) die "$EXIT_HOST" 'fingerprint mismatch' ;; esac
    count=$((count + 1))
  done < "$SSH_KNOWN_HOSTS_FILE"
  test "$count" = "$expected_count" && test "$approved" = "$expected_count" || die "$EXIT_HOST" 'ambiguous rotation set'
}

make_ssh_options() {
  SSH_OPTIONS=(-p "$DEPLOY_PORT" -i "$SSH_IDENTITY_FILE" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$SSH_KNOWN_HOSTS_FILE" -o BatchMode=yes -o ConnectTimeout=15)
  RSYNC_SSH="ssh -p $DEPLOY_PORT -i $SSH_IDENTITY_FILE -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$SSH_KNOWN_HOSTS_FILE -o BatchMode=yes -o ConnectTimeout=15"
  readonly RSYNC_SSH
}

cleanup_local() {
  local primary="$1" cleanup=0
  trap - EXIT HUP INT TERM; set +e; safe_rm "${LOCAL_STAGE:-}"; cleanup="$?"; set -e
  if test "$primary" -ne 0; then exit "$primary"; fi
  if test "$cleanup" -ne 0; then exit "$EXIT_REMOTE"; fi
}
signal_local() { trap - HUP INT TERM; exit "$EXIT_REMOTE"; }

stage_release_inputs() {
  local status path extra delta_tmp discovery_tmp discovery_sha
  LOCAL_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/braavo-release.XXXXXX")"
  REMOTE_INCOMING="$REMOTE_APP_ROOT/incoming/$RELEASE_COMMIT.$$"
  install -d -m 0700 "$LOCAL_STAGE/ENV" "$LOCAL_STAGE/packages/db/prisma"
  cp -p ENV/compose.prod.yaml "$LOCAL_STAGE/ENV/compose.prod.yaml"
  cp -Rp packages/db/prisma/migrations "$LOCAL_STAGE/packages/db/prisma/migrations"
  git cat-file -e "$PREVIOUS_RELEASE_COMMIT^{commit}" || die "$EXIT_MIGRATION" 'previous release commit unavailable'
  git cat-file -e "$RELEASE_COMMIT^{commit}" || die "$EXIT_MIGRATION" 'candidate release commit unavailable'
  delta_tmp="$LOCAL_STAGE/migration-delta.paths"
  discovery_tmp="$LOCAL_STAGE/migration-delta.name-status"
  : > "$delta_tmp"
  : > "$discovery_tmp"
  if ! git diff --name-status "$PREVIOUS_RELEASE_COMMIT" "$RELEASE_COMMIT" -- \
    packages/db/prisma/migrations > "$discovery_tmp"; then
    die "$EXIT_MIGRATION" 'migration delta discovery failed'
  fi
  test -f "$discovery_tmp" && test ! -L "$discovery_tmp" \
    || die "$EXIT_MIGRATION" 'migration delta discovery is not a regular file'
  discovery_sha="$(sha256sum "$discovery_tmp" | awk '{print $1}')" \
    || die "$EXIT_MIGRATION" 'migration delta discovery seal failed'
  while IFS=$'\t' read -r status path extra; do
    test -z "${extra:-}" || die "$EXIT_MIGRATION" 'migration rename/copy is manual review'
    case "$status:$path" in
      A:packages/db/prisma/migrations/*/migration.sql|M:packages/db/prisma/migrations/*/migration.sql)
        printf '%s\n' "$path" >> "$delta_tmp" ;;
      '') ;;
      *) die "$EXIT_MIGRATION" "migration delta is not additive/modified SQL: $status $path" ;;
    esac
  done < "$discovery_tmp"
  LC_ALL=C sort -u "$delta_tmp" -o "$delta_tmp"
  : > "$LOCAL_STAGE/migration-delta.sha256"
  while IFS= read -r path; do
    test -f "$LOCAL_STAGE/$path" && test ! -L "$LOCAL_STAGE/$path" \
      || die "$EXIT_MIGRATION" "manifested migration missing: $path"
    (cd "$LOCAL_STAGE" && sha256sum "$path") >> "$LOCAL_STAGE/migration-delta.sha256"
  done < "$delta_tmp"
  rm -f "$delta_tmp"
  delta_sha="$(sha256sum "$LOCAL_STAGE/migration-delta.sha256" | awk '{print $1}')"
  printf 'previousRelease=%s\ncandidateRelease=%s\napi=%s\nui=%s\ndiscoverySha256=%s\ndeltaSha256=%s\n' \
    "$PREVIOUS_RELEASE_COMMIT" "$RELEASE_COMMIT" "$API_IMAGE_REF" "$UI_IMAGE_REF" \
    "$discovery_sha" "$delta_sha" \
    > "$LOCAL_STAGE/migration-delta.meta"
  delta_discovery_matches_manifest "$discovery_tmp" "$LOCAL_STAGE/migration-delta.sha256" \
    || die "$EXIT_MIGRATION" 'migration discovery and manifest differ'
  migration_is_eligible "$LOCAL_STAGE" "$LOCAL_STAGE/migration-delta.sha256" \
    || die "$EXIT_MIGRATION" 'migration requires manual review'
  (cd "$LOCAL_STAGE" && {
    printf '%s\0' migration-delta.meta migration-delta.name-status migration-delta.sha256
    find ENV packages -type f -print0
  } | LC_ALL=C sort -z | xargs -0 sha256sum > release-inputs.sha256)
}

transfer_release_inputs() {
  ssh "${SSH_OPTIONS[@]}" "$TARGET" sudo install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" -m 0700 "$REMOTE_INCOMING" || die "$EXIT_REMOTE" 'secure staging failed'
  rsync -a --delete --chmod=Du=rwx,Dgo=,Fu=rw,Fgo= -e "$RSYNC_SSH" -- "$LOCAL_STAGE/" "$TARGET:$REMOTE_INCOMING/" || die "$EXIT_REMOTE" 'strict copy failed'
}

run_remote_release() {
  local incoming="$1" primary=0
  ssh "${SSH_OPTIONS[@]}" "$TARGET" sudo bash -s -- --remote "$RELEASE_COMMIT" "$API_IMAGE_REF" "$UI_IMAGE_REF" "$REMOTE_APP_ROOT" "$incoming" < "$0" || primary="$?"
  if test "$primary" -ne 0; then
    set +e; ssh "${SSH_OPTIONS[@]}" "$TARGET" sudo docker compose -p "$COMPOSE_PROJECT" ps >&2; set -e
    return "$primary"
  fi
}

local_main() {
  validate_inputs; validate_host_identity; TARGET="${DEPLOY_USER}@${DEPLOY_HOST}"; make_ssh_options
  trap 'cleanup_local "$?"' EXIT; trap signal_local HUP INT TERM
  stage_release_inputs
  ssh "${SSH_OPTIONS[@]}" "$TARGET" true || die "$EXIT_REMOTE" 'remote preflight failed'
  previous_json="$(ssh "${SSH_OPTIONS[@]}" "$TARGET" sudo cat /opt/braavolabs/releases/previous-good.json)" \
    || die "$EXIT_REMOTE" 'previous-good read failed'
  remote_release="$(printf '%s\n' "$previous_json" | sed -n 's/.*"release":"\([0-9a-f]*\)".*/\1/p')"
  remote_base_release="$(printf '%s\n' "$previous_json" | sed -n 's/.*"previousRelease":"\([0-9a-f]*\)".*/\1/p')"
  [[ "$remote_release" =~ ^[0-9a-f]{40}$ ]] || die "$EXIT_REMOTE" 'invalid previous-good release'
  if test "$remote_release" = "$RELEASE_COMMIT"; then
    test "$remote_base_release" = "$PREVIOUS_RELEASE_COMMIT" || die "$EXIT_MIGRATION" 'previous release drift'
  else
    test "$remote_release" = "$PREVIOUS_RELEASE_COMMIT" || die "$EXIT_MIGRATION" 'previous release drift'
  fi
  transfer_release_inputs
  run_remote_release "$REMOTE_INCOMING"
}

# BRA-096: the GitHub variable BRAAVOLABS_PREVIOUS_GOOD_COMMIT is only a floor
# and nobody updates it after a deploy. Resolve the effective previous release
# from the single verified source, the server's previous-good.json, and print
# ONLY the 40-hex commit on stdout (diagnostics go to stderr). Read-only.
# Accepted when the server release equals the variable, equals the candidate
# (idempotent retry; the main flow still checks previousRelease), or when ALL of
# these hold: it is a known commit, the variable is its ancestor, it is an
# ancestor of the candidate, and a v[0-9]* release tag points at it.
resolve_previous_main() {
  validate_inputs; validate_host_identity; TARGET="${DEPLOY_USER}@${DEPLOY_HOST}"; make_ssh_options
  ssh "${SSH_OPTIONS[@]}" "$TARGET" true >/dev/null || die "$EXIT_REMOTE" 'remote preflight failed'
  local json server base
  json="$(ssh "${SSH_OPTIONS[@]}" "$TARGET" sudo cat /opt/braavolabs/releases/previous-good.json)" \
    || die "$EXIT_REMOTE" 'previous-good read failed'
  server="$(printf '%s\n' "$json" | sed -n 's/.*"release":"\([0-9a-f]*\)".*/\1/p')"
  [[ "$server" =~ ^[0-9a-f]{40}$ ]] || die "$EXIT_REMOTE" 'invalid previous-good release'
  if test "$server" = "$RELEASE_COMMIT"; then
    # Idempotent retry of the candidate: the record's own previousRelease is the
    # base the main flow will demand, so it must pass the same policy below.
    base="$(printf '%s\n' "$json" | sed -n 's/.*"previousRelease":"\([0-9a-f]*\)".*/\1/p')"
    [[ "$base" =~ ^[0-9a-f]{40}$ ]] || die "$EXIT_REMOTE" 'invalid previous-good previousRelease'
    server="$base"
  fi
  if test "$server" = "$PREVIOUS_RELEASE_COMMIT"; then
    printf '%s\n' "$PREVIOUS_RELEASE_COMMIT"; return 0
  fi
  git rev-parse --verify --quiet "$server^{commit}" >/dev/null || die "$EXIT_MIGRATION" 'previous release drift: server commit unknown'
  git merge-base --is-ancestor "$PREVIOUS_RELEASE_COMMIT" "$server" || die "$EXIT_MIGRATION" 'previous release drift: variable is not an ancestor of server release'
  git merge-base --is-ancestor "$server" "$RELEASE_COMMIT" || die "$EXIT_MIGRATION" 'previous release drift: server release is not an ancestor of candidate'
  test -n "$(git tag --points-at "$server" 'v[0-9]*')" || die "$EXIT_MIGRATION" 'previous release drift: server release has no v[0-9]* tag'
  printf 'deploy-platform: previous release resolved from server record (variable=%s server=%s)\n' \
    "$PREVIOUS_RELEASE_COMMIT" "$server" >&2
  printf '%s\n' "$server"
}

if test "${1:-}" = --remote; then shift; remote_main "$@"
elif test "${1:-}" = --look-api-override; then
  look_rc=0
  look_said="$( (look_api_override "${2:-}") 2>&1 >/dev/null)" || look_rc=$?
  # Only the named checks are used. The last step named counts when the look ended there (3: it came to its end with a
  # refusal noted); everything else stays here.
  look_words="$(printf '%s\n' "$look_said" | awk -v rc="$look_rc" '
    /^deploy-platform: host override refused check=[a-z]+(-[a-z]+)*$/ { sub(/.*=/, ""); step = ""; if (!($0 in seen)) { seen[$0] = 1; out = out " " $0 }; next }
    /^deploy-platform: look check=[a-z]+(-[a-z]+)*$/ { sub(/.*=/, ""); step = $0 }
    END { if (rc != 0 && rc != 3 && step != "") out = out " " step; print out }')"
  if test "$look_rc" = 0 && test -z "$look_words"; then printf 'go-on\n'; else printf 'stop%s\n' "${look_words:- unknown}"; fi
elif test "${1:-}" = --resolve-previous; then resolve_previous_main
else local_main "$@"; fi
