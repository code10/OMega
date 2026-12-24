// OM Gateway — Composer Plus Menu & File/Folder Attachment Handling

export interface AttachmentMenuOptions {
  plusPopoverMenu: HTMLElement | null;
  inputPlusBtn: HTMLElement | null;
  plusMenuWrap: HTMLElement | null;
  menuAddFile: HTMLElement | null;
  attachFileInput: HTMLInputElement | null;
  menuAddFolder: HTMLElement | null;
  attachFolderInput: HTMLInputElement | null;
  menuMentions: HTMLElement | null;
  menuActions: HTMLElement | null;
  menuBrowser: HTMLElement | null;
  promptInput: HTMLTextAreaElement;
  attachedFiles: Array<Record<string, any>>;
  renderAttachedChips: () => void;
  updateSendBtnState: () => void;
  closeModelDropdown: () => void;
  getSuggestionHandlers: () => {
    insertTextAtCursor: (text: string) => void;
    showSuggestions: (mode: 'mentions' | 'actions') => void;
    closeInlineSuggestions: () => void;
  };
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const BINARY_EXT_RE = /\.(pdf|zip|tar|gz|7z|rar|exe|dll|bin|mp3|mp4|wav|mov|avi|ico|woff2?|ttf|eot|safetensors|onnx|gguf)$/i;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export function initAttachmentMenus(opts: AttachmentMenuOptions) {
  const {
    plusPopoverMenu,
    inputPlusBtn,
    plusMenuWrap,
    menuAddFile,
    attachFileInput,
    menuAddFolder,
    attachFolderInput,
    menuMentions,
    menuActions,
    menuBrowser,
    promptInput,
    attachedFiles,
    renderAttachedChips,
    updateSendBtnState,
    closeModelDropdown,
    getSuggestionHandlers
  } = opts;

  function openPlusMenu() {
    if (!plusPopoverMenu) return;
    closeModelDropdown();
    plusPopoverMenu.classList.add('open');
    if (inputPlusBtn) {
      inputPlusBtn.classList.add('active');
      inputPlusBtn.setAttribute('aria-expanded', 'true');
    }
    getSuggestionHandlers().closeInlineSuggestions();
  }

  function closePlusMenu() {
    if (!plusPopoverMenu) return;
    plusPopoverMenu.classList.remove('open');
    if (inputPlusBtn) {
      inputPlusBtn.classList.remove('active');
      inputPlusBtn.setAttribute('aria-expanded', 'false');
    }
  }

  // Add file action
  if (menuAddFile && attachFileInput) {
    menuAddFile.addEventListener('click', () => {
      closePlusMenu();
      attachFileInput.click();
    });
  }

  if (attachFileInput) {
    attachFileInput.addEventListener('change', async (e) => {
      const input = e.target as HTMLInputElement;
      const files = Array.from(input.files || []);
      for (const file of files) {
        const isImage = (file.type && file.type.startsWith('image/')) || IMAGE_EXT_RE.test(file.name);
        const isBinary = isImage || BINARY_EXT_RE.test(file.name);
        let content = '';
        let data = '';
        const mimeType = file.type || (isImage ? 'image/png' : 'application/octet-stream');

        if (isImage && file.size < 10 * 1024 * 1024) {
          try {
            const dataUrl = await readAsDataUrl(file);
            const commaIdx = dataUrl.indexOf(',');
            data = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl;
          } catch (_) { }
        } else if (!isBinary && file.size < 512 * 1024) {
          try {
            content = await file.text();
          } catch (_) { }
        }
        attachedFiles.push({
          id: Math.random().toString(36).slice(2, 9),
          name: file.name,
          size: file.size,
          type: mimeType,
          isFolder: false,
          isImage,
          data,
          content
        });
      }
      attachFileInput.value = '';
      renderAttachedChips();
    });
  }

  // Add folder action
  if (menuAddFolder && attachFolderInput) {
    menuAddFolder.addEventListener('click', () => {
      closePlusMenu();
      attachFolderInput.click();
    });
  }

  if (attachFolderInput) {
    attachFolderInput.addEventListener('change', async (e) => {
      const input = e.target as HTMLInputElement;
      const files = Array.from(input.files || []);
      if (files.length === 0) return;

      const firstPath = files[0].webkitRelativePath || '';
      const folderName = firstPath.split('/')[0] || 'folder';
      let totalSize = 0;
      const textFilesSummary: string[] = [];

      for (const file of files) {
        totalSize += file.size;
        if (textFilesSummary.length < 25 && file.size < 256 * 1024) {
          try {
            const txt = await file.text();
            textFilesSummary.push(`File: ${file.webkitRelativePath}\n${txt}`);
          } catch (_) { }
        }
      }

      attachedFiles.push({
        id: Math.random().toString(36).slice(2, 9),
        name: folderName,
        size: totalSize,
        isFolder: true,
        filesCount: files.length,
        content: textFilesSummary.join('\n\n')
      });

      attachFolderInput.value = '';
      renderAttachedChips();
    });
  }

  // Mentions action
  if (menuMentions) {
    menuMentions.addEventListener('click', () => {
      closePlusMenu();
      const { insertTextAtCursor, showSuggestions } = getSuggestionHandlers();
      insertTextAtCursor('@');
      showSuggestions('mentions');
    });
  }

  // Actions command
  if (menuActions) {
    menuActions.addEventListener('click', () => {
      closePlusMenu();
      const { insertTextAtCursor, showSuggestions } = getSuggestionHandlers();
      insertTextAtCursor('/');
      showSuggestions('actions');
    });
  }

  // Browser action
  if (menuBrowser) {
    menuBrowser.addEventListener('click', () => {
      closePlusMenu();
      if (!promptInput.value.trim()) {
        promptInput.value = 'Browse ';
      } else {
        getSuggestionHandlers().insertTextAtCursor(' Browse ');
      }
      promptInput.focus();
      updateSendBtnState();
    });
  }

  // Close menus when clicking outside
  document.addEventListener('click', (e) => {
    const target = e.target as Node;
    if (plusMenuWrap && !plusMenuWrap.contains(target)) {
      closePlusMenu();
    }
    const popover = document.getElementById('inlineSuggestionsPopover');
    if (popover && !popover.contains(target) && promptInput !== target) {
      getSuggestionHandlers().closeInlineSuggestions();
    }
  });

  return { openPlusMenu, closePlusMenu };
}
