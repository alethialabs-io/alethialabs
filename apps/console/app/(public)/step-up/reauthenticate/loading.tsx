// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { StepUpLoading } from "@/components/account/security/step-up/step-up-card";

/** /step-up/reauthenticate while the server reads the session and the organization: the card's shape. */
export default function StepUpReauthenticateLoading() {
	return <StepUpLoading />;
}
