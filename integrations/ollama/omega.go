package launch

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/ollama/ollama/cmd/config"
	"github.com/ollama/ollama/cmd/internal/fileutil"
	"github.com/ollama/ollama/envconfig"
)

const (
	omegaIntegrationName = "omega"
	omegaNpmPackage      = "omega-harness@latest"
	omegaDefaultNumCtx   = 65536
)

var (
	omegaLookPath = exec.LookPath
	omegaCommand  = exec.Command
	omegaGOOS     = runtime.GOOS
)

// Omega implements Runner for the OMega (omega-harness) coding-agent integration.
type Omega struct{}

func (o *Omega) String() string { return "OMega" }

func (o *Omega) Paths() []string {
	p, err := omegaConfigPath()
	if err != nil {
		return nil
	}
	if _, err := os.Stat(p); err == nil {
		return []string{p}
	}
	return nil
}

func (o *Omega) Configure(model string) error {
	return o.ConfigureWithModels(model, []LaunchModel{fallbackLaunchModel(model)})
}

func (o *Omega) ConfigureWithModels(primary string, models []LaunchModel) error {
	if primary == "" {
		return nil
	}
	numCtx := omegaResolveContextLength(primary, models)
	return writeOmegaConfig(primary, envconfig.Host().String(), numCtx)
}

func (o *Omega) CurrentModel() string {
	cfg, err := readOmegaConfig()
	if err != nil {
		return ""
	}
	provider, _ := cfg["provider"].(string)
	if !strings.EqualFold(provider, "ollama") {
		return ""
	}
	if m, _ := cfg["model"].(string); m != "" {
		return m
	}
	if providers, ok := cfg["providers"].(map[string]any); ok {
		if ollamaCfg, ok := providers["ollama"].(map[string]any); ok {
			if m, _ := ollamaCfg["model"].(string); m != "" {
				return m
			}
		}
	}
	return ""
}

func (o *Omega) Onboard() error {
	return config.MarkIntegrationOnboarded(omegaIntegrationName)
}

func (o *Omega) RequiresInteractiveOnboarding() bool { return false }

func (o *Omega) Run(model string, models []LaunchModel, args []string) error {
	baseURL := envconfig.Host().String()
	numCtx := omegaResolveContextLength(model, models)

	launchArgs := omegaLaunchArgs(model, baseURL, numCtx, args)
	cmd, err := omegaLaunchCommand(launchArgs)
	if err != nil {
		return err
	}
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Env = omegaLaunchEnv(os.Environ(), model, baseURL, numCtx)
	return cmd.Run()
}

func omegaResolveContextLength(primary string, models []LaunchModel) int {
	for _, m := range models {
		if m.Name == primary && m.ContextLength > 0 {
			return m.ContextLength
		}
	}
	if len(models) > 0 && models[0].ContextLength > 0 {
		return models[0].ContextLength
	}
	return omegaDefaultNumCtx
}

func omegaLaunchArgs(model, baseURL string, numCtx int, extra []string) []string {
	args := []string{
		"--provider", "ollama",
		"--base-url", baseURL,
		"--context-length", strconv.Itoa(numCtx),
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	return append(args, extra...)
}

func omegaLaunchEnv(env []string, model, baseURL string, numCtx int) []string {
	out := omegaUpsertEnv(env, "OM_PROVIDER", "ollama")
	if model != "" {
		out = omegaUpsertEnv(out, "OM_MODEL", model)
	}
	out = omegaUpsertEnv(out, "OLLAMA_HOST", baseURL)
	out = omegaUpsertEnv(out, "OLLAMA_NUM_CTX", strconv.Itoa(numCtx))
	return out
}

func omegaUpsertEnv(env []string, key, value string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			continue
		}
		out = append(out, entry)
	}
	return append(out, prefix+value)
}

func omegaConfigPath() (string, error) {
	if envPath := strings.TrimSpace(os.Getenv("OM_CONFIG_PATH")); envPath != "" {
		return envPath, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".omega", "config.json"), nil
}

func readOmegaConfig() (map[string]any, error) {
	p, err := omegaConfigPath()
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var cfg map[string]any
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

func writeOmegaConfig(model, baseURL string, numCtx int) error {
	p, err := omegaConfigPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}

	cfg := map[string]any{}
	if existing, err := readOmegaConfig(); err == nil && existing != nil {
		cfg = existing
	}

	if baseURL == "" {
		baseURL = "http://127.0.0.1:11434"
	}
	if numCtx <= 0 {
		numCtx = omegaDefaultNumCtx
	}

	cfg["provider"] = "ollama"
	cfg["model"] = model
	cfg["contextLength"] = numCtx

	providers, ok := cfg["providers"].(map[string]any)
	if !ok || providers == nil {
		providers = map[string]any{}
	}
	ollamaCfg, ok := providers["ollama"].(map[string]any)
	if !ok || ollamaCfg == nil {
		ollamaCfg = map[string]any{}
	}
	ollamaCfg["baseUrl"] = baseURL
	ollamaCfg["model"] = model
	ollamaCfg["contextLength"] = numCtx
	providers["ollama"] = ollamaCfg
	cfg["providers"] = providers

	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return fileutil.WriteFileAtomic(p, data, 0o644)
}

func findOmegaBinary() (string, error) {
	if p, err := omegaLookPath("omega"); err == nil {
		return p, nil
	}
	if p, err := omegaLookPath("om"); err == nil {
		return p, nil
	}
	return "", exec.ErrNotFound
}

func ensureOmegaInstalled() (string, error) {
	if p, err := findOmegaBinary(); err == nil {
		return p, nil
	}
	npm, err := omegaLookPath("npm")
	if err != nil {
		return "", fmt.Errorf("omega is not installed and npm (Node.js) is required\n\nInstall Node.js first:\n  https://nodejs.org/\n\nThen re-run:\n  ollama launch omega")
	}

	ok, err := ConfirmPrompt("OMega is not installed. Install with npm?")
	if err != nil {
		return "", err
	}
	if !ok {
		return "", fmt.Errorf("omega installation cancelled")
	}

	fmt.Fprintln(os.Stderr, "\nInstalling OMega...")
	cmd := omegaCommand(npm, "install", "-g", omegaNpmPackage)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if _, npxErr := omegaLookPath("npx"); npxErr != nil {
			return "", fmt.Errorf("failed to install omega: %w", err)
		}
		return "", nil
	}

	p, err := findOmegaBinary()
	if err != nil {
		return "", fmt.Errorf("omega was installed but the binary was not found on PATH\n\nYou may need to restart your shell")
	}
	fmt.Fprintf(os.Stderr, "%sOMega installed successfully%s\n\n", ansiGreen, ansiReset)
	return p, nil
}

func omegaLaunchCommand(args []string) (*exec.Cmd, error) {
	if bin, err := findOmegaBinary(); err == nil {
		return omegaNodeShimCommand(bin, []string{"node_modules", "omega-harness", "bin", "om.js"}, args)
	}
	npx, err := omegaLookPath("npx")
	if err != nil {
		return nil, fmt.Errorf("omega is not installed; install with `npm install -g %s`", omegaNpmPackage)
	}
	return omegaNodeShimCommand(
		npx,
		[]string{"node_modules", "npm", "bin", "npx-cli.js"},
		append([]string{"--yes", omegaNpmPackage}, args...),
	)
}

func omegaIsCommandShim(bin string) bool {
	ext := strings.ToLower(filepath.Ext(bin))
	return ext == ".cmd" || ext == ".bat"
}

func omegaNodeShimCommand(shim string, entrypointParts, args []string) (*exec.Cmd, error) {
	if omegaGOOS != "windows" || !omegaIsCommandShim(shim) {
		return omegaCommand(shim, args...), nil
	}
	node, err := omegaLookPath("node")
	if err != nil {
		return nil, fmt.Errorf("node is required to run %s on Windows: %w", filepath.Base(shim), err)
	}
	entrypoint := filepath.Join(append([]string{filepath.Dir(shim)}, entrypointParts...)...)
	if _, err := os.Stat(entrypoint); err != nil {
		return nil, fmt.Errorf("resolve Windows entrypoint for %s: %w", filepath.Base(shim), err)
	}
	return omegaCommand(node, append([]string{entrypoint}, args...)...), nil
}
