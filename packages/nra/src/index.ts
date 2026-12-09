// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @repo/nra: the monthly VAT filing package of a company registered under чл. 100, ал. 1 ЗДДС —
// DEKLAR.TXT, PRODAGBI.TXT, POKUPKI.TXT, VIES.TXT (ППЗДДС Приложения № 12 и № 15), the чл. 117
// protocols and SUMMARY.md — from two JSON inputs (input.ts). Pure: no database, no network, no
// secrets, no PDF library (a protocol renderer is injected). Specification:
// docs/legal/NRA_FILE_FORMATS.md. Also the monthly Наредба Н-18 Приложение № 38 audit file of the
// e-shop (audit.ts, audit-input.ts); its XSD check is the separate entry `@repo/nra/xsd`.

export {
	AUDIT_OPEN_QUESTIONS,
	AUDIT_PAYMENT_METHODS,
	type AuditDocument,
	type AuditInput,
	type AuditInputFile,
	type AuditLine,
	type AuditRefund,
	auditDocumentSchema,
	auditInputSchema,
	auditLineSchema,
	auditOtherNumberSchema,
	auditRefundSchema,
	auditShopSchema,
	checkAuditInput,
	type PaymCode,
	type ParsedAudit,
	parseAuditInput,
	REFUND_METHODS,
	STRIPE_PAYM,
	STRIPE_PROC_ID,
	TAX_GROUP_RATE,
	TAX_GROUPS,
	type TaxGroup,
} from "./audit-input";
export {
	type AssembledAudit,
	type AssembleOptions,
	assembleAuditInput,
	type AuditFeed,
	auditFeedSchema,
	auditLineOf,
	type AuditOrdersFile,
	auditOrdersFileSchema,
	parseAuditFeed,
	parseAuditOrders,
} from "./audit-orders";
export {
	type AuditBuildOptions,
	type AuditEncoding,
	type AuditFileResult,
	type AuditTotals,
	auditDueDate,
	auditTaxGroupOf,
	buildAuditFile,
	type TaxGroupTotal,
} from "./audit";
export {
	checkNraInput,
	checkSalesFile,
	type NraInput,
	type NraInputFile,
	nraInputSchema,
	type NraPurchase,
	type NraSupplier,
	type Parsed,
	parseNraInput,
	parseProtocolRequest,
	parseSalesFile,
	PURCHASE_TREATMENTS,
	type ProtocolRequest,
	protocolRequestSchema,
	type PurchaseTreatment,
	SALE_TREATMENTS,
	type SalesDocument,
	type SalesFile,
	type SalesFileInput,
	salesFileSchema,
	type SaleTreatment,
	toCents,
} from "./input";
export { buildNraFiles, type DeklarCells, deklarCells, FILER_NAME, type NraFiles } from "./files";
export { DEKLAR_FIELDS, type FieldSpec, POKUPKI_FIELDS, PRODAGBI_FIELDS, recordWidth } from "./layout";
export {
	addDays,
	buildNraMonth,
	buildSingleProtocol,
	convertToEurCents,
	type MonthWindow,
	monthWindow,
	type NraMonth,
	type ReverseChargeProtocol,
	VAT_RATE_PERCENT,
	vatOf,
} from "./month";
export { isProtocolData, type ProtocolData, protocolDataSchema, protocolFromData } from "./protocol-data";
export { buildNraPackage, type NraOutputFile, type NraPackage } from "./package";
export { type ProtocolLayout, type ProtocolPair, protocolLayout, type ProtocolRenderer, protocolText } from "./protocol";
export { centsToDecimal, NraError } from "./record";
export { ACCOUNTANT_QUESTIONS, dueDate } from "./summary";
export { euVatNumberOf, isEuCountry, NO_EU_VAT_ID } from "./vat-number";
