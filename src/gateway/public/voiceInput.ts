export interface VoiceInputDeps {
  voiceBtn: HTMLElement | null;
  promptInput: HTMLTextAreaElement;
  autoResizePromptInput: () => void;
  updateSendBtnState: () => void;
}

export function initVoiceInput(deps: VoiceInputDeps): {
  stopIfRecording: () => void;
} {
  const { voiceBtn, promptInput, autoResizePromptInput, updateSendBtnState } = deps;
  let voiceRecognition: any = null;
  let isVoiceRecording = false;
  let stopVoiceRecordingFn = () => { };
  const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

  if (voiceBtn) {
    if (!SpeechRecognition) {
      voiceBtn.title = 'Speech recognition not supported in this browser';
      voiceBtn.style.opacity = '0.35';
      voiceBtn.addEventListener('click', () => {
        alert('Voice input is not supported in this browser. Please use Chrome, Edge, or Brave for Web Speech recognition.');
      });
    } else {
      voiceRecognition = new SpeechRecognition();
      voiceRecognition.continuous = true;
      voiceRecognition.interimResults = true;
      voiceRecognition.lang = navigator.language || 'en-US';

      let basePromptText = '';

      voiceRecognition.onstart = () => {
        isVoiceRecording = true;
        voiceBtn.classList.add('recording');
        voiceBtn.title = 'Listening... Speak now (Click to stop)';
        basePromptText = promptInput.value;
        if (basePromptText && !basePromptText.endsWith(' ')) {
          basePromptText += ' ';
        }
      };

      voiceRecognition.onresult = (event: any) => {
        let interimTranscript = '';
        let finalTranscript = '';

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const transcript = event.results[i][0].transcript;
          if (event.results[i].isFinal) {
            finalTranscript += transcript + ' ';
          } else {
            interimTranscript += transcript;
          }
        }

        if (finalTranscript) {
          basePromptText += finalTranscript;
        }

        promptInput.value = basePromptText + interimTranscript;
        autoResizePromptInput();
      };

      voiceRecognition.onerror = (event: any) => {
        if (event.error !== 'no-speech') {
          console.warn('Speech recognition error:', event.error);
        }
        stopVoiceRecording();
      };

      voiceRecognition.onend = () => {
        stopVoiceRecording();
      };

      function stopVoiceRecording() {
        isVoiceRecording = false;
        voiceBtn?.classList.remove('recording');
        if (voiceBtn) voiceBtn.title = 'Voice Input (Speech-to-Text)';
        updateSendBtnState();
        promptInput.focus();
      }
      stopVoiceRecordingFn = stopVoiceRecording;

      voiceBtn.addEventListener('click', () => {
        if (isVoiceRecording) {
          try { voiceRecognition.stop(); } catch (_) { }
          stopVoiceRecording();
        } else {
          try {
            voiceRecognition.start();
          } catch (err) {
            console.warn('Failed to start voice recognition:', err);
          }
        }
      });
    }
  }

  return {
    stopIfRecording: () => {
      if (isVoiceRecording) {
        if (voiceRecognition) {
          try { voiceRecognition.stop(); } catch (_) { }
        }
        stopVoiceRecordingFn();
      }
    }
  };
}
