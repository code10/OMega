# Registering `omega` in `ollama/ollama/cmd/launch/registry.go`

1. Copy `integrations/ollama/omega.go` -> `cmd/launch/omega.go` and `integrations/ollama/omega_test.go` -> `cmd/launch/omega_test.go` in your `ollama/ollama` fork.
2. Add `"omega"` to `launcherIntegrationOrder` in `cmd/launch/registry.go`.
3. Add this `IntegrationSpec` entry to `integrationSpecs` in `cmd/launch/registry.go`:

```go
	{
		Name:        omegaIntegrationName,
		Runner:      &Omega{},
		Aliases:     []string{"omega-harness", "om"},
		Description: "Local-first AI engineering agent harness",
		Install: IntegrationInstallSpec{
			CheckInstalled: func() bool {
				_, err := findOmegaBinary()
				return err == nil
			},
			EnsureInstalled: func() error {
				_, err := ensureOmegaInstalled()
				return err
			},
			URL:     "https://github.com/code10/OMega",
			Command: []string{"npm", "install", "-g", omegaNpmPackage},
		},
	},
```

4. Run `go test ./cmd/launch/...` in your `ollama/ollama` fork and open the PR referencing your `ollama/ollama` feature-request issue.
