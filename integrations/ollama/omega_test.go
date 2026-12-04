package launch

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestOmegaConfigureAndCurrentModel(t *testing.T) {
	tmpDir := t.TempDir()
	cfgPath := filepath.Join(tmpDir, "config.json")
	t.Setenv("OM_CONFIG_PATH", cfgPath)

	initial := `{"temperature":0.1,"providers":{"openai":{"model":"gpt-4o"}}}`
	if err := os.WriteFile(cfgPath, []byte(initial), 0o644); err != nil {
		t.Fatalf("write initial config: %v", err)
	}

	o := &Omega{}
	if err := o.ConfigureWithModels("qwen3:8b", []LaunchModel{{Name: "qwen3:8b", ContextLength: 131072}}); err != nil {
		t.Fatalf("ConfigureWithModels failed: %v", err)
	}

	if got := o.CurrentModel(); got != "qwen3:8b" {
		t.Fatalf("expected CurrentModel()=qwen3:8b, got %q", got)
	}

	data, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}

	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("unmarshal config: %v", err)
	}

	if parsed["provider"] != "ollama" {
		t.Fatalf("expected provider=ollama, got %v", parsed["provider"])
	}
	if parsed["contextLength"] != float64(131072) {
		t.Fatalf("expected contextLength=131072, got %v", parsed["contextLength"])
	}
	if parsed["temperature"] != 0.1 {
		t.Fatalf("expected existing temperature=0.1 to be preserved, got %v", parsed["temperature"])
	}

	providers := parsed["providers"].(map[string]any)
	if providers["openai"] == nil {
		t.Fatalf("expected existing openai provider config to be preserved")
	}
	ollamaCfg := providers["ollama"].(map[string]any)
	if ollamaCfg["model"] != "qwen3:8b" {
		t.Fatalf("expected ollama model=qwen3:8b, got %v", ollamaCfg["model"])
	}
}

func TestOmegaLaunchArgsAndEnv(t *testing.T) {
	args := omegaLaunchArgs("qwen3:8b", "http://127.0.0.1:11434", 65536, []string{"--json"})
	want := []string{"--provider", "ollama", "--base-url", "http://127.0.0.1:11434", "--context-length", "65536", "--model", "qwen3:8b", "--json"}
	if len(args) != len(want) {
		t.Fatalf("args len mismatch: got %v, want %v", args, want)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Fatalf("arg[%d]: got %q, want %q", i, args[i], want[i])
		}
	}

	env := omegaLaunchEnv([]string{"OM_PROVIDER=openai", "KEEP=1"}, "qwen3:8b", "http://127.0.0.1:11434", 65536)
	envMap := map[string]string{}
	for _, entry := range env {
		for i := 0; i < len(entry); i++ {
			if entry[i] == '=' {
				envMap[entry[:i]] = entry[i+1:]
				break
			}
		}
	}
	if envMap["OM_PROVIDER"] != "ollama" || envMap["OM_MODEL"] != "qwen3:8b" || envMap["OLLAMA_NUM_CTX"] != "65536" || envMap["KEEP"] != "1" {
		t.Fatalf("unexpected env map: %+v", envMap)
	}
}
