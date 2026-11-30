# COMMITTED ON PURPOSE, like ../terraform.tfvars: a bare plan reads only this file, and the state
# bucket must live in the SAME project as the parent stack. Alethia's dedicated e2e GCP project since
# 2026-11-30 (the former e2e project's billing account is closed). Everything else keeps its
# default: an EU multi-region bucket named alethia-tofu-state-<project_id>, plus its `-logs` sink.
project_id = "alethia-labs-e2e"
