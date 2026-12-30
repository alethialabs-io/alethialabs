// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package routing builds console URLs for the CLI from the console's OWN route tree.
//
// # Why this exists
//
// The CLI used to build one deep link: `{origin}/dashboard`, a legacy catch-all that 307s to the
// org root. `alethia project get boutique --open` therefore did not open the project, and nothing
// could notice, because the URL was a string literal in a Go file and the route tree is a set of
// directories in a Next.js app.
//
// routes_gen.go is GENERATED from that tree (scripts/lib/console-routes.mjs, the same manifest the
// conformance guards read) by apps/console/scripts/gen-go-routes.ts. A route the console renames or
// removes disappears from the constants, and every builder over it stops compiling — which is the
// whole point: a route rename fails the build instead of silently breaking the CLI. The CI gate
// regenerates the file and diffs it; `pnpm check:route-parity` does the same locally.
//
// Direction of authority: the console owns its routes, so TS generates and Go consumes.
package routing

import (
	"fmt"
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/names"
)

// Expand fills a route pattern's `[param]` segments and returns the path.
//
// It refuses a missing parameter, a parameter the pattern does not take, an empty value, and a
// catch-all pattern (`[[...rest]]`) — each of those would render as a plausible URL that goes
// somewhere else. The `~` segment is the console's org-scoped marker and is kept verbatim.
func Expand(pattern string, params map[string]string) (string, error) {
	if strings.Contains(pattern, "[...") || strings.Contains(pattern, "[[") {
		return "", fmt.Errorf("routing: %s is a catch-all route and has no single URL", pattern)
	}
	used := map[string]bool{}
	segments := strings.Split(strings.TrimPrefix(pattern, "/"), "/")
	out := make([]string, 0, len(segments))
	for _, seg := range segments {
		if !strings.HasPrefix(seg, "[") {
			out = append(out, seg)
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(seg, "["), "]")
		value, ok := params[name]
		if !ok || value == "" {
			return "", fmt.Errorf("routing: %s needs a value for [%s]", pattern, name)
		}
		used[name] = true
		out = append(out, value)
	}
	var extra []string
	for name := range params {
		if !used[name] {
			extra = append(extra, name)
		}
	}
	if len(extra) > 0 {
		sort.Strings(extra)
		return "", fmt.Errorf("routing: %s does not take %s", pattern, strings.Join(extra, ", "))
	}
	return "/" + strings.Join(out, "/"), nil
}

// URL is Expand with the console origin in front.
func URL(origin, pattern string, params map[string]string) (string, error) {
	path, err := Expand(pattern, params)
	if err != nil {
		return "", err
	}
	return strings.TrimRight(origin, "/") + path, nil
}

// Org is the organization's overview page.
func Org(origin, org string) (string, error) {
	return URL(origin, RouteOrg, map[string]string{"org": org})
}

// Project is a project's page, addressed by the org slug and the project SLUG.
func Project(origin, org, projectSlug string) (string, error) {
	return URL(origin, RouteOrgProject, map[string]string{"org": org, "project": projectSlug})
}

// Job is one job's page.
func Job(origin, org, jobID string) (string, error) {
	return URL(origin, RouteOrgJobsID, map[string]string{"org": org, "id": jobID})
}

// Jobs is the org's job list.
func Jobs(origin, org string) (string, error) {
	return URL(origin, RouteOrgJobs, map[string]string{"org": org})
}

// ProjectLinkSlug is the `[project]` segment of a project's console link: the slug the server
// returned for it. A link is never rebuilt from the name when the slug is known, because the slug
// is not a function of the name: a second project whose name gives the same slug is suffixed
// server-side (`pickFreeSlug`), a rename keeps the slug, and a non-Latin name is transliterated.
//
// Only a console that predates the slug on the wire sends none; the link is then derived from the
// name with the shared slugifier, exactly as before, and a name that does not match its project's
// slug gives a link that 404s rather than one that opens a different project.
func ProjectLinkSlug(slug, projectName string) string {
	if slug != "" {
		return slug
	}
	return names.Slugify(projectName, "project", names.SlugMaxLength)
}
