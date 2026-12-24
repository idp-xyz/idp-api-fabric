package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"go.idp.xyz/idp-api-fabric/internal/policyreview/adapters/openapi/prepare"
)

type list []string

func (l *list) String() string     { return strings.Join(*l, ",") }
func (l *list) Set(s string) error { *l = append(*l, s); return nil }

// runPrepare makes the contract of what is published out of the document an
// application generates of itself.
func runPrepare(args []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("fabric-import prepare", flag.ContinueOnError)
	flags.SetOutput(stderr)
	in := flags.String("in", "", "the OpenAPI document of the application, JSON or YAML")
	out := flags.String("out", "", "where the prepared contract is written, as JSON")
	var chosen prepare.Selection
	flags.Var((*list)(&chosen.Include), "include", "publish the paths under this one (repeatable; default all)")
	flags.Var((*list)(&chosen.Exclude), "exclude", "leave out the paths under this one (repeatable)")
	flags.Var((*list)(&chosen.Segments), "exclude-segment", "leave out every path with this segment (repeatable)")
	flags.BoolVar(&chosen.IngressToken, "ingress-token", false, "state that every operation needs the token of the ingress")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", flags.Arg(0))
	}
	if *in == "" || *out == "" {
		return errors.New("-in and -out are required")
	}
	content, err := os.ReadFile(*in)
	if err != nil {
		return err
	}
	read := prepare.ReadJSON
	if extension := strings.ToLower(filepath.Ext(*in)); extension == ".yaml" || extension == ".yml" {
		read = prepare.ReadYAML
	}
	document, err := read(content)
	if err != nil {
		return fmt.Errorf("%s: %w", *in, err)
	}
	done, err := chosen.Apply(document)
	if err != nil {
		return err
	}
	written := document.Write()
	if err := os.WriteFile(*out, written, 0o644); err != nil {
		return err
	}

	var summary strings.Builder
	fmt.Fprintf(&summary, "operations: %d kept, %d dropped\n", done.Kept, done.Dropped)
	total := 0
	var kinds []string
	for kind, count := range done.Components {
		total += count
		kinds = append(kinds, fmt.Sprintf("%s %d", kind, count))
	}
	slices.Sort(kinds)
	fmt.Fprintf(&summary, "components dropped: %d", total)
	if total > 0 {
		fmt.Fprintf(&summary, " (%s)", strings.Join(kinds, ", "))
	}
	summary.WriteByte('\n')
	if chosen.IngressToken {
		fmt.Fprintf(&summary, "ingress token: %d operations said they need none and now need it; %d keep schemes of their own\n",
			done.Anonymous, done.OwnAuth)
	}
	fmt.Fprintf(&summary, "size: %d bytes, was %d\n", len(written), len(content))
	if _, err := io.WriteString(stdout, summary.String()); err != nil {
		return err
	}
	if len(written) > maxBytes {
		fmt.Fprintf(stderr, "warning: a revision takes at most %d bytes\n", maxBytes)
	}
	for _, warning := range done.Warnings {
		fmt.Fprintln(stderr, "warning: "+warning)
	}
	return nil
}
