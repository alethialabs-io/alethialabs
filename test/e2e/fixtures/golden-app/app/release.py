# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
"""The one line a proof run changes to make a bad release.

G11 pushes a commit that sets BROKEN = True: /healthz then answers 500, the workload alert must
fire, and the rollback must bring the previous commit back. Every other commit keeps it False.
"""

BROKEN = False
