// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"sort"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

// FlagScope says where a flag a command accepts is declared.
type FlagScope string

// The flag scopes.
const (
	// ScopeLocal is a flag the command declares itself, persistent or not.
	ScopeLocal FlagScope = "local"
	// ScopeInherited is a persistent flag of an ancestor below the root.
	ScopeInherited FlagScope = "inherited"
	// ScopeGlobal is a persistent flag of the root, accepted by every command.
	ScopeGlobal FlagScope = "global"
)

// Flag is one flag a command accepts.
type Flag struct {
	// Name is the long name, without dashes.
	Name string `json:"name"`
	// Shorthand is the one-letter form, or empty.
	Shorthand string `json:"shorthand,omitempty"`
	// Type is the value type as pflag names it: string, bool, int, duration, stringArray, ….
	Type string `json:"type"`
	// TakesValue reports that the flag consumes the next word when written without `=`. A flag with a
	// no-option default (a bool, a count) does not.
	TakesValue bool `json:"takes_value"`
	// Scope says where the flag is declared.
	Scope FlagScope `json:"scope"`
}

// Positional is one positional argument of a command's usage line.
type Positional struct {
	// Name is the placeholder without its brackets: `addon-id`.
	Name string `json:"name"`
	// Required reports a `<name>` placeholder; `[name]` is optional.
	Required bool `json:"required"`
	// Variadic reports a placeholder ending in `...`.
	Variadic bool `json:"variadic"`
}

// Command is what the generator needs to know about one runnable command: its usage, its flags and
// its registry entry. It is built from the live cobra tree by FromCobra, so the matrix and the CLI
// cannot disagree about what a command accepts.
type Command struct {
	// Path is the full path, starting with the root's name: "alethia project create".
	Path string `json:"path"`
	// Positionals are the positionals of the usage line, in order.
	Positionals []Positional `json:"positionals"`
	// Flags are the flags the command accepts, root globals excluded (see Tree.Globals).
	Flags []Flag `json:"flags"`
	// Examples are the registry's example command lines, verbatim.
	Examples []string `json:"examples"`
	// Mutates, Destructive, LongRunning and Idempotent are the registry's facts.
	Mutates     bool `json:"mutates"`
	Destructive bool `json:"destructive"`
	LongRunning bool `json:"long_running"`
	Idempotent  bool `json:"idempotent"`
	// Output is the registry's output kind: table, document, secret or none.
	Output string `json:"output"`
	// OutputShadowed reports that the command declares its own --output (a file path), so the root's
	// `-o json` cannot be given to it.
	OutputShadowed bool `json:"output_shadowed"`
	// Hidden reports a command that is not listed. It still runs when named.
	Hidden bool `json:"hidden"`
}

// Rel returns the path without the root's name: "project create".
func (c Command) Rel() string {
	_, rest, _ := strings.Cut(c.Path, " ")
	return rest
}

// Words returns the path's words without the root's name.
func (c Command) Words() []string {
	return strings.Fields(c.Rel())
}

// Flag returns the flag the command accepts under name, looking at its own flags first.
func (c Command) Flag(name string) (Flag, bool) {
	for _, f := range c.Flags {
		if f.Name == name {
			return f, true
		}
	}
	return Flag{}, false
}

// Tree is the generator's view of the whole CLI.
type Tree struct {
	// Root is the root command's name: "alethia".
	Root string `json:"root"`
	// Globals are the root's persistent flags, accepted by every command.
	Globals []Flag `json:"globals"`
	// Commands are the runnable commands, sorted by path.
	Commands []Command `json:"commands"`
}

// Global returns the root flag named name.
func (t Tree) Global(name string) (Flag, bool) {
	for _, f := range t.Globals {
		if f.Name == name {
			return f, true
		}
	}
	return Flag{}, false
}

// Lookup is how FromCobra reads the command registry: the entry for a command path.
type Lookup func(path string) (cmdmeta.Meta, bool)

// helpFlag is the flag cobra adds to every command. It is not part of any command's surface here.
const helpFlag = "help"

// outputFlag is the root's format flag, which a subcommand may shadow with a path flag of its own.
const outputFlag = "output"

// builtin reports a command cobra itself adds (help, the completion scripts, the hidden completion
// back end). They are not the CLI's surface and the inventory does not count them.
func builtin(cmd *cobra.Command) bool {
	for c := cmd; c != nil && c.HasParent(); c = c.Parent() {
		if c.Parent().HasParent() {
			continue
		}
		name := c.Name()
		return name == "help" || name == "completion" || strings.HasPrefix(name, "__")
	}
	return false
}

// flagOf converts a pflag flag.
func flagOf(f *pflag.Flag, scope FlagScope) Flag {
	return Flag{
		Name:       f.Name,
		Shorthand:  f.Shorthand,
		Type:       f.Value.Type(),
		TakesValue: f.NoOptDefVal == "",
		Scope:      scope,
	}
}

// positionalsOf reads the positional placeholders of a usage line: every word after the command's
// name that is wrapped in <> or [], with `[flags]` left out.
func positionalsOf(use string) []Positional {
	words := strings.Fields(use)
	if len(words) < 2 {
		return []Positional{}
	}
	out := []Positional{}
	for _, w := range words[1:] {
		if w == "[flags]" {
			continue
		}
		variadic := strings.HasSuffix(w, "...")
		w = strings.TrimSuffix(w, "...")
		switch {
		case strings.HasPrefix(w, "<") && strings.HasSuffix(w, ">"):
			out = append(out, Positional{Name: strings.Trim(w, "<>"), Required: true, Variadic: variadic})
		case strings.HasPrefix(w, "[") && strings.HasSuffix(w, "]"):
			out = append(out, Positional{Name: strings.Trim(w, "[]"), Variadic: variadic})
		}
	}
	return out
}

// FromCobra builds the generator's view of the tree under root. Every runnable command is included,
// hidden ones too (a hidden command still runs when named), and cobra's own commands are not. Call
// it after the registry has been applied, so the --dry-run flags the registry adds are present.
func FromCobra(root *cobra.Command, lookup Lookup) Tree {
	global := map[string]bool{helpFlag: true}
	var globals []Flag
	root.PersistentFlags().VisitAll(func(f *pflag.Flag) {
		global[f.Name] = true
		globals = append(globals, flagOf(f, ScopeGlobal))
	})
	sort.Slice(globals, func(i, j int) bool { return globals[i].Name < globals[j].Name })

	tree := Tree{Root: root.Name(), Globals: globals, Commands: []Command{}}
	var visit func(cmd *cobra.Command)
	visit = func(cmd *cobra.Command) {
		for _, child := range cmd.Commands() {
			if builtin(child) {
				continue
			}
			if child.Runnable() {
				tree.Commands = append(tree.Commands, commandOf(child, lookup, global))
			}
			visit(child)
		}
	}
	visit(root)
	sort.Slice(tree.Commands, func(i, j int) bool { return tree.Commands[i].Path < tree.Commands[j].Path })
	return tree
}

// commandOf builds one command's view.
func commandOf(cmd *cobra.Command, lookup Lookup, global map[string]bool) Command {
	m, _ := lookup(cmd.CommandPath())
	c := Command{
		Path:        cmd.CommandPath(),
		Positionals: positionalsOf(cmd.Use),
		Flags:       []Flag{},
		Examples:    []string{},
		Mutates:     m.Mutates,
		Destructive: m.Destructive,
		LongRunning: m.LongRunning,
		Idempotent:  m.Idempotent,
		Output:      string(m.Output),
		Hidden:      cmd.Hidden,
	}
	if c.Output == "" {
		c.Output = string(cmdmeta.OutputNone)
	}
	for _, ex := range m.Examples {
		c.Examples = append(c.Examples, ex.Cmd)
	}
	seen := map[string]bool{}
	add := func(f *pflag.Flag, scope FlagScope) {
		if f.Name == helpFlag || seen[f.Name] {
			return
		}
		if global[f.Name] && cmd.Root().PersistentFlags().Lookup(f.Name) == f {
			return
		}
		seen[f.Name] = true
		c.Flags = append(c.Flags, flagOf(f, scope))
	}
	cmd.LocalFlags().VisitAll(func(f *pflag.Flag) { add(f, ScopeLocal) })
	cmd.InheritedFlags().VisitAll(func(f *pflag.Flag) { add(f, ScopeInherited) })
	if own := cmd.Flags().Lookup(outputFlag); own != nil && own != cmd.Root().PersistentFlags().Lookup(outputFlag) {
		c.OutputShadowed = true
	}
	sort.Slice(c.Flags, func(i, j int) bool { return c.Flags[i].Name < c.Flags[j].Name })
	return c
}
