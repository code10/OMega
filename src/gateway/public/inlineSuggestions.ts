import { escapeHtml } from './utils.js';

export interface InlineSuggestionsDeps {
  promptInput: HTMLTextAreaElement;
  inlineSuggestionsPopover: HTMLElement | null;
  suggestionsList: HTMLElement | null;
  suggestionsHeader: HTMLElement | null;
  closeSuggestionsBtn: HTMLElement | null;
  autoResizePromptInput: () => void;
  closeModelDropdown?: () => void;
  closePlusMenu: () => void;
  sendMessage: () => void;
}

export const MENTION_ITEMS = [
  { label: '@workspace', desc: 'Current files and repository structure' },
  { label: '@memory', desc: 'Agent persistent long-term memory' },
  { label: '@skills', desc: 'Available tools and execution skills' },
  { label: '@system', desc: 'System specifications, CPU, and OS' }
];

export const ACTION_ITEMS = [
  { label: '/clear', desc: 'Clear page clean as new (keeps current session)' },
  { label: '/new', desc: 'Start a new conversation session' },
  { label: '/cloud', desc: 'Switch inference mode to Cloud (Gemini, GPT, Claude)' },
  { label: '/local', desc: 'Switch inference mode to Local (vLLM, LM Studio, OM)' },
  { label: '/browse', desc: 'Search the web or inspect a webpage URL' },
  { label: '/skills', desc: 'List loaded agent skills' },
  { label: '/models', desc: 'Browse and switch AI models' },
  { label: '/recommend', desc: 'Recommend best local model format (MLX/GGUF/NVFP4) or check a Hugging Face repo' },
  { label: '/help', desc: 'Show available commands and usage' }
];

export function initInlineSuggestions(deps: InlineSuggestionsDeps): {
  insertTextAtCursor: (text: string) => void;
  showSuggestions: (type: string, query?: string) => void;
  closeInlineSuggestions: () => void;
} {
  const {
    promptInput,
    inlineSuggestionsPopover,
    suggestionsList,
    suggestionsHeader,
    closeSuggestionsBtn,
    autoResizePromptInput,
    closeModelDropdown,
    closePlusMenu,
    sendMessage
  } = deps;

  let activeSuggestionType: string | null = null;
  let activeSuggestionItems: Array<{ label: string; desc: string }> = [];
  let selectedSuggestionIndex = 0;

  function insertTextAtCursor(textToInsert: string) {
    promptInput.focus();
    const start = promptInput.selectionStart || 0;
    const end = promptInput.selectionEnd || 0;
    const val = promptInput.value;
    promptInput.value = val.substring(0, start) + textToInsert + val.substring(end);
    promptInput.selectionStart = promptInput.selectionEnd = start + textToInsert.length;
    autoResizePromptInput();
  }

  function closeInlineSuggestions() {
    if (inlineSuggestionsPopover) {
      inlineSuggestionsPopover.classList.remove('show');
      inlineSuggestionsPopover.style.display = 'none';
      selectedSuggestionIndex = 0;
      activeSuggestionItems = [];
      activeSuggestionType = null;
    }
  }

  function insertSelectedSuggestion(item: { label: string; desc: string } | undefined, type?: string | null) {
    if (!item) return;
    const val = promptInput.value;
    const cursorPos = promptInput.selectionStart || val.length;
    const textBeforeCursor = val.slice(0, cursorPos);
    const textAfterCursor = val.slice(cursorPos);
    const trigger = (type || activeSuggestionType) === 'mentions' ? '@' : '/';
    const lastTriggerIdx = textBeforeCursor.lastIndexOf(trigger);

    const newBefore = lastTriggerIdx !== -1
      ? textBeforeCursor.substring(0, lastTriggerIdx) + item.label + ' '
      : textBeforeCursor + item.label + ' ';

    promptInput.value = newBefore + textAfterCursor;
    const newCursor = newBefore.length;
    promptInput.setSelectionRange(newCursor, newCursor);
    promptInput.focus();
    closeInlineSuggestions();
    autoResizePromptInput();
  }

  function updateSelectedSuggestionDOM() {
    if (!suggestionsList) return;
    const items = suggestionsList.querySelectorAll('.suggestion-item');
    items.forEach((itemEl, idx) => {
      if (idx === selectedSuggestionIndex) {
        itemEl.classList.add('selected');
        itemEl.scrollIntoView({ block: 'nearest' });
      } else {
        itemEl.classList.remove('selected');
      }
    });
  }

  function showSuggestions(type: string, query = '') {
    if (!inlineSuggestionsPopover || !suggestionsList || !suggestionsHeader) return;
    if (typeof closeModelDropdown === 'function') closeModelDropdown();
    closePlusMenu();

    activeSuggestionType = type;
    const allItems = type === 'mentions' ? MENTION_ITEMS : ACTION_ITEMS;
    suggestionsHeader.textContent = type === 'mentions' ? 'Mention Context (@)' : 'Actions & Commands (/)';

    const cleanQuery = (query || '').trim().toLowerCase();
    activeSuggestionItems = allItems.filter((item) => {
      if (!cleanQuery) return true;
      const labelWithoutPrefix = item.label.slice(1).toLowerCase();
      return (
        item.label.toLowerCase().includes(cleanQuery) ||
        labelWithoutPrefix.includes(cleanQuery) ||
        item.desc.toLowerCase().includes(cleanQuery)
      );
    });

    selectedSuggestionIndex = 0;
    suggestionsList.innerHTML = '';

    if (activeSuggestionItems.length === 0) {
      suggestionsList.innerHTML = '<div class="dropdown-loading-item">No matching suggestions</div>';
    } else {
      activeSuggestionItems.forEach((item, idx) => {
        const itemEl = document.createElement('div');
        itemEl.className = `dropdown-model-item suggestion-item ${idx === 0 ? 'selected' : ''}`;
        itemEl.dataset.index = String(idx);
        itemEl.innerHTML = `
          <div class="dropdown-item-info">
            <div class="suggestion-title-row">
              <span class="suggestion-tag-pill">${type === 'mentions' ? 'CONTEXT' : 'ACTION'}</span>
              <span class="dropdown-item-title">${escapeHtml(item.label)}</span>
            </div>
            <span class="dropdown-item-sub">${escapeHtml(item.desc)}</span>
          </div>
        `;

        itemEl.addEventListener('mouseenter', () => {
          selectedSuggestionIndex = idx;
          updateSelectedSuggestionDOM();
        });

        itemEl.addEventListener('click', (e) => {
          e.stopPropagation();
          insertSelectedSuggestion(item, type);
        });

        suggestionsList.appendChild(itemEl);
      });
    }

    inlineSuggestionsPopover.classList.add('show');
    inlineSuggestionsPopover.style.display = 'flex';
  }

  if (closeSuggestionsBtn) {
    closeSuggestionsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeInlineSuggestions();
      promptInput.focus();
    });
  }

  promptInput.addEventListener('input', () => {
    autoResizePromptInput();

    const val = promptInput.value;
    const cursorPos = promptInput.selectionStart || val.length;
    const textBeforeCursor = val.slice(0, cursorPos);
    const lastWord = textBeforeCursor.split(/\s/).pop() || '';

    if (lastWord.startsWith('@')) {
      showSuggestions('mentions', lastWord.slice(1));
    } else if (lastWord.startsWith('/')) {
      showSuggestions('actions', lastWord.slice(1));
    } else {
      closeInlineSuggestions();
    }
  });

  promptInput.addEventListener('keydown', (e) => {
    const isSuggestionsOpen =
      inlineSuggestionsPopover &&
      (inlineSuggestionsPopover.classList.contains('show') || inlineSuggestionsPopover.style.display === 'flex');

    if (isSuggestionsOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (activeSuggestionItems.length > 0) {
          selectedSuggestionIndex = (selectedSuggestionIndex + 1) % activeSuggestionItems.length;
          updateSelectedSuggestionDOM();
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (activeSuggestionItems.length > 0) {
          selectedSuggestionIndex = (selectedSuggestionIndex - 1 + activeSuggestionItems.length) % activeSuggestionItems.length;
          updateSelectedSuggestionDOM();
        }
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        if (activeSuggestionItems.length > 0 && selectedSuggestionIndex >= 0 && selectedSuggestionIndex < activeSuggestionItems.length) {
          e.preventDefault();
          insertSelectedSuggestion(activeSuggestionItems[selectedSuggestionIndex], activeSuggestionType);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeInlineSuggestions();
        return;
      }
    }

    if (e.key === 'Escape') {
      closeInlineSuggestions();
      closePlusMenu();
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      closeInlineSuggestions();
      closePlusMenu();
      sendMessage();
    }
  });

  return { insertTextAtCursor, showSuggestions, closeInlineSuggestions };
}
