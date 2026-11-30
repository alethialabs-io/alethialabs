#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Fails on a component that runs a form (`useForm`) and keeps the form's step in `useState`
// (#6953, spec WIZ-W8; the convention is apps/console/lib/wizard/README.md, "Where state lives").
//
// WHY THIS EXISTS. A step held in `useState` is invisible to the address bar: browser Back leaves
// the form instead of going one step back, a refresh starts over, and a link cannot name a step.
// The wizard engine (apps/console/lib/wizard/) keeps the step in the URL, the values in one
// react-hook-form, and an irreversible step behind a server answer, so none of that happens. Every
// multi-step form in the console runs on it; the sign-in form was the last one that did not.
//
// ENFORCING. Any finding exits 1; CI runs it in the "Authz / open-core guards" job. There is NO
// allowlist and there will not be one: a multi-step form moves onto the engine, it is never excused.
//
// WHAT IS MATCHED. A `useState(…)` call that holds a step, whose NEAREST enclosing function also
// calls `useForm(…)` itself — the same component or hook, not one nested inside it. "Holds a step":
//   · step-name — the state's name (the first element of the array it is destructured into) is
//                 `step`, or a camelCase name with `Step` as a word in it: `currentStep`,
//                 `activeStep`, `stepIndex`, `stepId`. `footsteps` and `steppe` are not;
//   · step-type — the type argument names a type whose name ends in `Step` or `Steps`:
//                 `useState<Step>`, `useState<WizardStep | null>`, `useState<SignInStep>`.
// Both `useState` and `React.useState` count; so do `useForm` and `RHF.useForm`.
//
// WHAT IS READ. Tracked `.ts/.tsx` files under apps/ and packages/, minus tests (`tests/`, `e2e/`,
// `__tests__/`, `*.test.*`, `*.spec.*`), type declarations and node_modules. They are parsed with
// the TypeScript compiler, so a comment or a string that mentions either hook is not a call.
//
// WHAT IS DELIBERATELY NOT MATCHED, so nobody reads this as more than it is:
//   · a step held under another name (`const [page, setPage] = useState(0)` in a two-page form),
//     or in `useReducer`, a ref or a store. This reads names and types, not intent; a new
//     spelling in use belongs in the rules below, with a self-test case;
//   · a step held in one component and the form in another (a parent with the step, a child with
//     `useForm`). The rule is per function, because that is what "a component" can mean to a parser;
//   · `useForm` reached through a hook (`useWizard` calls it inside the engine). That is the point:
//     the engine is the one place a form and a step meet;
//   · `.js/.jsx/.mjs` files — the console's components are TypeScript.
//
// Usage:  node scripts/check-wizard-standard.mjs [--self-test]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require_ = createRequire(import.meta.url);
const ts = require_("typescript");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const RULE_IDS = ["step-name", "step-type"];

const FIX =
	"move the form onto the wizard engine (apps/console/lib/wizard/, `useWizard` or `useWizardEngine`): the step lives in the URL, the values in the engine's one react-hook-form — see apps/console/lib/wizard/README.md";

const EXTS = /\.(ts|tsx)$/;

/** A state name that holds a step: `step`, or `Step` as a camelCase word (`currentStep`, `stepIndex`). */
const STEP_NAME = /^step(?:[A-Z0-9_]|$)|[a-z0-9]Step(?:[A-Z0-9_]|s?$)/;

/** A type name that is a step: ends in `Step` or `Steps` (`Step`, `WizardStep`, `SignInSteps`). */
const STEP_TYPE = /(?:^|[^A-Za-z0-9_])[A-Za-z0-9_]*Steps?\b/;

/** Is this tracked path one the guard reads (by location alone)? */
export function inScope(path) {
	if (!EXTS.test(path)) return false;
	if (!(path.startsWith("apps/") || path.startsWith("packages/"))) return false;
	if (/(^|\/)(tests|__tests__|e2e|node_modules)\//.test(path)) return false;
	if (/\.(test|spec)\.[a-z]+$/.test(path)) return false;
	if (/\.d\.ts$/.test(path)) return false;
	return true;
}

/** Whether `node` is a call of the hook `name`, bare or through a namespace (`React.useState`). */
function isHookCall(node, name) {
	if (!ts.isCallExpression(node)) return false;
	const callee = node.expression;
	if (ts.isIdentifier(callee)) return callee.text === name;
	if (ts.isPropertyAccessExpression(callee)) return callee.name.text === name;
	return false;
}

/** Whether `node` starts a function scope of its own. */
function isFunctionLike(node) {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node)
	);
}

/** The nearest function `node` sits in, or the source file at top level. */
function enclosingFunction(node) {
	let at = node.parent;
	while (at !== undefined && !isFunctionLike(at) && !ts.isSourceFile(at)) at = at.parent;
	return at;
}

/** The name `const [name, set] = useState()` gives the state, or null when it is not destructured so. */
function stateName(call) {
	const decl = call.parent;
	if (decl === undefined || !ts.isVariableDeclaration(decl) || decl.initializer !== call) return null;
	if (!ts.isArrayBindingPattern(decl.name)) return null;
	const first = decl.name.elements[0];
	if (first === undefined || !ts.isBindingElement(first) || !ts.isIdentifier(first.name)) return null;
	return first.name.text;
}

/** Which rule a `useState` call holds a step by, or null when it holds none. */
function stepRule(call, sf) {
	const name = stateName(call);
	if (name !== null && STEP_NAME.test(name)) return "step-name";
	const typeArg = call.typeArguments?.[0];
	if (typeArg !== undefined && STEP_TYPE.test(typeArg.getText(sf))) return "step-type";
	return null;
}

/** Findings for one source text, ignoring scope: `{ rule, line, text }` per step-in-useState beside a useForm. */
export function findStepStates(src, path = "x.tsx") {
	const sf = ts.createSourceFile(
		path,
		src,
		ts.ScriptTarget.Latest,
		true,
		path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	/** Functions that call `useForm` directly. */
	const formOwners = new Set();
	/** `useState` calls that hold a step, with their rule. */
	const stepStates = [];
	const visit = (node) => {
		if (isHookCall(node, "useForm")) formOwners.add(enclosingFunction(node));
		if (isHookCall(node, "useState")) {
			const rule = stepRule(node, sf);
			if (rule !== null) stepStates.push({ node, rule });
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	const raw = src.split("\n");
	return stepStates
		.filter(({ node }) => formOwners.has(enclosingFunction(node)))
		.map(({ node, rule }) => {
			const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
			return { rule, line, text: (raw[line - 1] ?? "").trim() };
		});
}

/** Every finding across a set of `[path, source]` files, each tagged with its path. */
export function scan(files) {
	const findings = [];
	for (const [path, src] of files) {
		if (!inScope(path)) continue;
		for (const f of findStepStates(src, path)) findings.push({ path, ...f });
	}
	return findings;
}

/** The tracked files this guard reads, with their contents. */
function trackedSources(root) {
	const listed = execFileSync("git", ["ls-files", "-z", "apps", "packages"], {
		cwd: root,
		maxBuffer: 64 * 1024 * 1024,
	})
		.toString()
		.split("\0")
		.filter((p) => p && inScope(p));
	return listed.map((p) => [p, readFileSync(join(root, p), "utf8")]);
}

/**
 * Prints the findings through `out` / `err` and returns the exit code. Both the CLI and the
 * self-test go through here, so the self-test's seeded run is the same path CI's run takes.
 */
export function report(findings, scanned, out = console.log, err = console.error) {
	for (const f of findings) err(`✗ ${f.path}:${f.line}  [${f.rule}]  ${f.text}`);
	if (findings.length === 0) {
		out(`✓ check-wizard-standard: ${scanned} files, no form keeps its step in useState`);
		return 0;
	}
	err(`\n    fix: ${FIX}`);
	err(
		`\n✗ check-wizard-standard: ${findings.length} form(s) keep a step in useState, in ${scanned} files read. There is no allowlist: move the form onto the engine.`,
	);
	return 1;
}

/** Each case is [description, path, source, expected rules]. The exit code is the test. */
function selfTest() {
	const C = "apps/console/components/x.tsx";
	const form = "const f = useForm({});";
	const cases = [
		// Positive controls: each must be found.
		["a typed Step state beside useForm", C, `function A() { ${form} const [s, setS] = useState<Step>("a"); }`, ["step-type"]],
		["a state named step", C, `function A() { ${form} const [step, setStep] = useState("a"); }`, ["step-name"]],
		["currentStep", C, `const A = () => { ${form} const [currentStep, set] = useState(0); };`, ["step-name"]],
		["stepIndex", C, `function A() { ${form} const [stepIndex, set] = useState(0); }`, ["step-name"]],
		["a union typed WizardStep | null", C, `function A() { ${form} const [x, set] = useState<WizardStep | null>(null); }`, ["step-type"]],
		["React.useState and RHF.useForm", C, `function A() { RHF.useForm(); const [step, s] = React.useState(1); }`, ["step-name"]],
		["the sign-in form as it was", C, `export function AuthForm() {\n const [step, setStep] = useState<Step>("providers");\n const emailForm = useForm<EmailValues>({});\n}`, ["step-name"]],
		["a custom hook", "apps/console/components/use-x.ts", `export function useX() { ${form} const [step, s] = useState(0); }`, ["step-name"]],
		["a package is read", "packages/ui/src/x.tsx", `function A() { ${form} const [step, s] = useState(0); }`, ["step-name"]],
		// Negative controls: each must stay silent.
		["a step without a form", C, `function A() { const [step, setStep] = useState(0); }`, []],
		["a form without a step", C, `function A() { ${form} const [open, setOpen] = useState(false); }`, []],
		["the form and the step in different components", C, `function A() { ${form} }\nfunction B() { const [step, s] = useState(0); }`, []],
		["a step in a nested function", C, `function A() { ${form} const inner = () => { const [step, s] = useState(0); }; }`, []],
		["useForm reached through a hook", C, `function A() { const w = useWizard(d, o); const [step, s] = useState(0); }`, []],
		["names that are not a step", C, `function A() { ${form} const [footsteps, a] = useState(0); const [steppe, b] = useState(0); const [stepper, c] = useState(0); }`, []],
		["a type that is not a step", C, `function A() { ${form} const [x, s] = useState<Stepper>(null); const [y, t] = useState<Footstep2>(null); }`, []],
		["a comment and a string", C, `function A() {\n // const [step, s] = useState<Step>();\n const t = "useForm(); useState<Step>()"; }`, []],
		["a tests/ dir is out of scope", "apps/console/tests/x.test.tsx", `function A() { ${form} const [step, s] = useState(0); }`, []],
		["a colocated test is out of scope", "packages/ui/src/x.test.tsx", `function A() { ${form} const [step, s] = useState(0); }`, []],
		["outside apps/ and packages/", "ee/console/x.tsx", `function A() { ${form} const [step, s] = useState(0); }`, []],
		["a .mjs file is not read", "apps/console/scripts/x.mjs", `function A() { ${form} const [step, s] = useState(0); }`, []],
	];
	let failed = 0;
	for (const [name, path, src, want] of cases) {
		const got = scan([[path, src]]).map((f) => f.rule);
		if (JSON.stringify(got) !== JSON.stringify(want)) {
			failed++;
			console.error(`✗ self-test: ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
		}
	}
	// Line numbers point at the useState call.
	const lined = scan([[C, `function A() {\n${form}\nconst [step, s] = useState(0);\n}`]])[0];
	if (lined?.line !== 3) {
		failed++;
		console.error(`✗ self-test: reported line ${lined?.line}, want 3`);
	}
	// Enforcement: a seeded site, run through the same report() the CLI exits with, exits 1; a
	// tree with no site exits 0. Output is swallowed so the seeded findings do not read as real.
	const quiet = () => {};
	const seeded = scan([[C, `function A() { ${form} const [step, s] = useState(0); }`]]);
	const seededExit = report(seeded, 1, quiet, quiet);
	if (seeded.length !== 1 || seededExit !== 1) {
		failed++;
		console.error(`✗ self-test: a seeded site exited ${seededExit} with ${seeded.length} finding(s), want exit 1 with 1`);
	}
	const cleanExit = report(scan([[C, `function A() { ${form} }`]]), 1, quiet, quiet);
	if (cleanExit !== 0) {
		failed++;
		console.error(`✗ self-test: a tree with no site exited ${cleanExit}, want 0`);
	}
	if (failed) {
		console.error(`check-wizard-standard --self-test: ${failed} failure(s)`);
		return 1;
	}
	console.log(`✓ check-wizard-standard --self-test: ${cases.length} cases behave, both directions; a seeded site exits 1`);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	const files = trackedSources(ROOT);
	process.exit(report(scan(files), files.length));
}
