// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package hcloudcost

// Hetzner Cloud list prices, in EUR, excluding VAT.
//
// SOURCE: the Hetzner Cloud API, read 2026-12-18 — `GET /v1/server_types` and
// `GET /v1/load_balancer_types` (each type's `prices[]`, per location: `price_monthly.net` and
// `price_hourly.net`) and `GET /v1/pricing` (`primary_ips`, `floating_ips`, `volume`, `image`,
// `server_backup`; `currency` "EUR"). Cross-checked the same day against
// https://www.hetzner.com/cloud/regular-performance/ , https://www.hetzner.com/cloud/load-balancer
// and https://docs.hetzner.com/cloud/servers/primary-ips/overview .
//
// The website quotes a server or a load balancer "incl. IPv4": CPX22 in Nuremberg reads €19.99 there
// and €19.49 here, LB11 €7.49 there and €6.99 here. The difference is exactly the €0.50 Primary IPv4,
// which the API prices — and Hetzner bills — as its own line. That is why the IPv4 is priced
// separately below, and why a server that gets an automatic IPv4 adds it (see pricer.go).
//
// Prices differ by LOCATION (CPX22: fsn1/nbg1 €19.49, hel1 €16.49, sin €26.49), so the table is keyed
// by location. A type missing from a location is not sold there; the pricer leaves it unpriced rather
// than borrowing another location's figure.
//
// The monthly figure is Hetzner's monthly CAP: Hetzner bills by the hour and stops at that cap, so a
// resource that runs the whole month costs exactly the cap.
//
// To refresh: read the same three endpoints with any project token and replace the figures, with
// the new date above. A changed figure changes only this file and the expectations in prices_test.go.

// price is one list price: the monthly cap and the hourly rate, in EUR excl. VAT.
type price struct {
	monthly float64
	hourly  float64
}

// serverTypePrices is the price of each hcloud_server `server_type`, per location.
var serverTypePrices = map[string]map[string]price{
	// Shared vCPU, AMD — current generation.
	"cpx02": {"fsn1": {5.99, 0.0096}, "nbg1": {5.99, 0.0096}, "hel1": {4.99, 0.0080}, "sin": {7.49, 0.0120}},
	"cpx12": {"fsn1": {11.49, 0.0184}, "nbg1": {11.49, 0.0184}, "hel1": {9.49, 0.0152}, "sin": {15.49, 0.0248}},
	"cpx22": {"fsn1": {19.49, 0.0312}, "nbg1": {19.49, 0.0312}, "hel1": {16.49, 0.0264}, "sin": {26.49, 0.0425}},
	"cpx32": {"fsn1": {35.49, 0.0569}, "nbg1": {35.49, 0.0569}, "hel1": {29.99, 0.0481}, "sin": {48.99, 0.0785}},
	"cpx42": {"fsn1": {69.49, 0.1114}, "nbg1": {69.49, 0.1114}, "hel1": {58.99, 0.0945}, "sin": {93.49, 0.1498}},
	"cpx52": {"fsn1": {100.49, 0.1610}, "nbg1": {100.49, 0.1610}, "hel1": {84.99, 0.1362}, "sin": {134.49, 0.2155}},
	"cpx62": {"fsn1": {129.99, 0.2083}, "nbg1": {129.99, 0.2083}, "hel1": {110.49, 0.1771}, "sin": {171.99, 0.2756}},
	// Shared vCPU, AMD — previous generation, still sold (the only CPX line in ash and hil).
	"cpx11": {"fsn1": {5.49, 0.0088}, "nbg1": {5.49, 0.0088}, "hel1": {5.49, 0.0088}, "ash": {17.49, 0.0280}, "hil": {17.49, 0.0280}, "sin": {9.99, 0.0160}},
	"cpx21": {"fsn1": {9.49, 0.0152}, "nbg1": {9.49, 0.0152}, "hel1": {9.49, 0.0152}, "ash": {31.99, 0.0513}, "hil": {31.99, 0.0513}, "sin": {18.49, 0.0296}},
	"cpx31": {"fsn1": {17.49, 0.0280}, "nbg1": {17.49, 0.0280}, "hel1": {17.49, 0.0280}, "ash": {62.49, 0.1001}, "hil": {62.49, 0.1001}, "sin": {32.49, 0.0521}},
	"cpx41": {"fsn1": {32.49, 0.0521}, "nbg1": {32.49, 0.0521}, "hel1": {32.49, 0.0521}, "ash": {120.49, 0.1931}, "hil": {120.49, 0.1931}, "sin": {55.49, 0.0889}},
	"cpx51": {"fsn1": {70.99, 0.1138}, "nbg1": {70.99, 0.1138}, "hel1": {70.99, 0.1138}, "ash": {237.99, 0.3814}, "hil": {237.99, 0.3814}, "sin": {99.99, 0.1602}},
	// Shared vCPU, Intel.
	"cx23": {"fsn1": {5.49, 0.0088}, "nbg1": {5.49, 0.0088}, "hel1": {5.49, 0.0088}},
	"cx33": {"fsn1": {8.49, 0.0136}, "nbg1": {8.49, 0.0136}, "hel1": {8.49, 0.0136}},
	"cx43": {"fsn1": {15.99, 0.0256}, "nbg1": {15.99, 0.0256}, "hel1": {15.99, 0.0256}},
	"cx53": {"fsn1": {29.49, 0.0473}, "nbg1": {29.49, 0.0473}, "hel1": {29.49, 0.0473}},
	// Shared vCPU, Arm (Ampere).
	"cax11": {"fsn1": {5.99, 0.0096}, "nbg1": {5.99, 0.0096}, "hel1": {5.99, 0.0096}},
	"cax21": {"fsn1": {10.49, 0.0168}, "nbg1": {10.49, 0.0168}, "hel1": {10.49, 0.0168}},
	"cax31": {"fsn1": {20.99, 0.0336}, "nbg1": {20.99, 0.0336}, "hel1": {20.99, 0.0336}},
	"cax41": {"fsn1": {40.99, 0.0657}, "nbg1": {40.99, 0.0657}, "hel1": {40.99, 0.0657}},
	// Dedicated vCPU, AMD.
	"ccx13": {"fsn1": {42.99, 0.0689}, "nbg1": {42.99, 0.0689}, "hel1": {36.49, 0.0585}, "ash": {43.49, 0.0697}, "hil": {43.49, 0.0697}, "sin": {53.99, 0.0865}},
	"ccx23": {"fsn1": {85.99, 0.1378}, "nbg1": {85.99, 0.1378}, "hel1": {72.99, 0.1170}, "ash": {87.49, 0.1402}, "hil": {87.49, 0.1402}, "sin": {108.49, 0.1739}},
	"ccx33": {"fsn1": {138.49, 0.2219}, "nbg1": {138.49, 0.2219}, "hel1": {117.49, 0.1883}, "ash": {140.99, 0.2259}, "hil": {140.99, 0.2259}, "sin": {174.49, 0.2796}},
	"ccx43": {"fsn1": {275.99, 0.4423}, "nbg1": {275.99, 0.4423}, "hel1": {234.49, 0.3758}, "ash": {279.49, 0.4479}, "hil": {279.49, 0.4479}, "sin": {340.99, 0.5465}},
	"ccx53": {"fsn1": {533.49, 0.8550}, "nbg1": {533.49, 0.8550}, "hel1": {452.99, 0.7259}, "ash": {538.49, 0.8630}, "hil": {538.49, 0.8630}, "sin": {651.99, 1.0449}},
	"ccx63": {"fsn1": {853.49, 1.3678}, "nbg1": {853.49, 1.3678}, "hel1": {724.99, 1.1618}, "ash": {859.99, 1.3782}, "hil": {859.99, 1.3782}, "sin": {1036.49, 1.6610}},
}

// loadBalancerTypePrices is the price of each hcloud_load_balancer `load_balancer_type`. The API
// lists the same figure in every location (fsn1, nbg1, hel1, ash, hil, sin), so it is not keyed by
// location. It excludes the load balancer's public IPv4, which is priced separately.
var loadBalancerTypePrices = map[string]price{
	"lb11": {6.99, 0.0112},
	"lb21": {20.99, 0.0336},
	"lb31": {42.49, 0.0681},
}

// primaryIPv4 is a Primary IPv4, the same in every location. A Primary IPv6 is free.
var primaryIPv4 = price{0.50, 0.0008}

// floatingIPv4MonthlyEUR and floatingIPv6MonthlyEUR are the monthly prices of a Floating IP, the
// same in every location. The API states no hourly figure for them.
const (
	floatingIPv4MonthlyEUR = 3.00
	floatingIPv6MonthlyEUR = 1.00
)

// volumePerGBMonthEUR is the price of one GB of block storage (hcloud_volume) per month.
const volumePerGBMonthEUR = 0.0572

// serverBackupShare is what enabling backups on a server adds: 20% of the server's price.
const serverBackupShare = 0.20

// hoursPerMonth converts a monthly price that has no published hourly rate into one. It is the
// same 730 that Infracost and the console's list-price estimate use.
const hoursPerMonth = 730

// Currency is the currency every figure in this file is in.
const Currency = "EUR"

// PricesAsOf is the date the figures in this file were read from Hetzner (see SOURCE above).
const PricesAsOf = "2026-12-18"
