// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"fmt"
	"regexp"
	"strings"
)

// Example is one registry example, read into the words a process receives.
type Example struct {
	// Piped reports that the example feeds the command something on stdin (`printf … | alethia …`).
	Piped bool
	// Items are the words after the command's path, grouped: one item per flag (with its value) and
	// one per positional, in order.
	Items []Item
}

// Item is one flag with its value, or one positional.
type Item struct {
	// Flag is the flag's long name, or empty for a positional.
	Flag string
	// Words are the item's words as they appear on the command line.
	Words []string
}

// envAssignment matches a leading `NAME=value` word of a shell line.
var envAssignment = regexp.MustCompile(`^[A-Z_][A-Z0-9_]*=`)

// splitWords splits a shell-like line into words. Single and double quotes group, a backslash
// escapes the next character outside single quotes, and a `|` outside quotes is its own word. It
// does not expand anything.
func splitWords(line string) ([]string, error) {
	var words []string
	var cur strings.Builder
	inWord := false
	quote := rune(0)
	escaped := false
	flush := func() {
		if inWord {
			words = append(words, cur.String())
			cur.Reset()
			inWord = false
		}
	}
	for _, r := range line {
		switch {
		case escaped:
			cur.WriteRune(r)
			escaped = false
		case quote != 0:
			if r == quote {
				quote = 0
			} else if r == '\\' && quote == '"' {
				escaped = true
			} else {
				cur.WriteRune(r)
			}
		case r == '\\':
			escaped, inWord = true, true
		case r == '"' || r == '\'':
			quote, inWord = r, true
		case r == ' ' || r == '\t' || r == '\n':
			flush()
		case r == '|':
			flush()
			words = append(words, "|")
		default:
			cur.WriteRune(r)
			inWord = true
		}
	}
	if quote != 0 {
		return nil, fmt.Errorf("unterminated %c quote", quote)
	}
	if escaped {
		return nil, fmt.Errorf("trailing backslash")
	}
	flush()
	return words, nil
}

// ParseExample reads one registry example of cmd. It takes the last stage of a pipeline, drops
// leading environment assignments, and requires the line to name the root and then cmd's path. The
// rest is grouped into items with cmd's flags: a flag that takes a value and is written without `=`
// takes the next word with it.
func ParseExample(root string, cmd Command, globals []Flag, line string) (Example, error) {
	words, err := splitWords(line)
	if err != nil {
		return Example{}, err
	}
	ex := Example{}
	for i := len(words) - 1; i >= 0; i-- {
		if words[i] == "|" {
			ex.Piped = true
			words = words[i+1:]
			break
		}
	}
	for len(words) > 0 && envAssignment.MatchString(words[0]) {
		words = words[1:]
	}
	if len(words) == 0 || words[0] != root {
		return Example{}, fmt.Errorf("does not start with %q", root)
	}
	words = words[1:]
	path := cmd.Words()
	if len(words) < len(path) {
		return Example{}, fmt.Errorf("names fewer words than %q", cmd.Path)
	}
	for i, w := range path {
		if words[i] != w {
			return Example{}, fmt.Errorf("is not an example of %q", cmd.Path)
		}
	}
	ex.Items = groupItems(words[len(path):], cmd, globals)
	return ex, nil
}

// lookupFlag finds a flag by long name or shorthand among the command's flags and the globals.
func lookupFlag(cmd Command, globals []Flag, long, short string) (Flag, bool) {
	for _, set := range [][]Flag{cmd.Flags, globals} {
		for _, f := range set {
			if (long != "" && f.Name == long) || (short != "" && f.Shorthand == short) {
				return f, true
			}
		}
	}
	return Flag{}, false
}

// groupItems groups the words after a command's path into flags and positionals.
func groupItems(words []string, cmd Command, globals []Flag) []Item {
	items := []Item{}
	for i := 0; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "--":
			items = append(items, Item{Flag: "--", Words: []string{w}})
			for _, rest := range words[i+1:] {
				items = append(items, Item{Words: []string{rest}})
			}
			return items
		case strings.HasPrefix(w, "--"):
			name, _, inline := strings.Cut(strings.TrimPrefix(w, "--"), "=")
			item := Item{Flag: name, Words: []string{w}}
			if f, ok := lookupFlag(cmd, globals, name, ""); ok && f.TakesValue && !inline && i+1 < len(words) {
				item.Words = append(item.Words, words[i+1])
				i++
			}
			items = append(items, item)
		case strings.HasPrefix(w, "-") && len(w) > 1:
			short := w[1:2]
			f, ok := lookupFlag(cmd, globals, "", short)
			item := Item{Flag: short, Words: []string{w}}
			if ok {
				item.Flag = f.Name
				if f.TakesValue && len(w) == 2 && i+1 < len(words) {
					item.Words = append(item.Words, words[i+1])
					i++
				}
			}
			items = append(items, item)
		default:
			items = append(items, Item{Words: []string{w}})
		}
	}
	return items
}

// Positionals returns the indexes of the example's positional items.
func (e Example) Positionals() []int {
	var out []int
	for i, it := range e.Items {
		if it.Flag == "" {
			out = append(out, i)
		}
	}
	return out
}

// HasFlag reports whether the example gives the flag named name.
func (e Example) HasFlag(name string) bool {
	for _, it := range e.Items {
		if it.Flag == name {
			return true
		}
	}
	return false
}

// Without returns the example's words with the item at index i left out.
func (e Example) Without(i int) []string {
	var out []string
	for j, it := range e.Items {
		if j != i {
			out = append(out, it.Words...)
		}
	}
	return nonNil(out)
}

// WithoutFlag returns the example's words with every occurrence of the flag named name left out.
func (e Example) WithoutFlag(name string) []string {
	var out []string
	for _, it := range e.Items {
		if it.Flag != name {
			out = append(out, it.Words...)
		}
	}
	return nonNil(out)
}

// Words returns the example's words after the command's path.
func (e Example) Words() []string {
	return e.WithoutFlag("\x00")
}

// nonNil returns s, or an empty slice for nil, so a case serialises its arguments as [] rather than
// null.
func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}
