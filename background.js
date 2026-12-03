const CONTEXT_MENU_ID = 'study-read-selection';

function registerContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Study Read Selection',
      contexts: ['selection']
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenu();
});

async function triggerReadInTab(tabId, fallbackText = '') {
  if (typeof tabId !== 'number') return;

  const payload = {
    type: 'SR_READ_SELECTION',
    fallbackText
  };

  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch (_err) {
    // Content script may not be loaded on tabs opened prior to installation.
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ['content.css']
      });
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js']
      });
      await chrome.tabs.sendMessage(tabId, payload);
    } catch (_injectErr) {
      // Restricted pages (chrome://, Chrome Web Store, etc.) cannot be scripted.
    }
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID && tab && typeof tab.id === 'number') {
    triggerReadInTab(tab.id, info.selectionText || '');
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'study-read-selection') return;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab && typeof activeTab.id === 'number') {
      await triggerReadInTab(activeTab.id, '');
    }
  } catch (_err) {
    // Ignore when no active tab is accessible.
  }
});

// =========================================================================
// Free Gemini 3.8 Flash TTS Proxy (avoids page CORS/CSP in content scripts)
// =========================================================================
async function synthesizeWithGemini({ apiKey, text, voice }) {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  const body = {
    model: 'gemini-3.8-flash-tts',
    input: [
      {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text,
            annotations: [
              {
                type: 'speech_metadata',
                style: 'clear, natural, warm, and well-paced for studying'
              }
            ]
          }
        ]
      }
    ],
    response_format: {
      type: 'audio'
    },
    generation_config: {
      speech_config: [
        { voice: voice || 'Kore' }
      ]
    }
  };

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    let errMsg = `HTTP ${resp.status}`;
    try {
      const errJson = await resp.json();
      if (errJson && errJson.error && errJson.error.message) {
        errMsg = errJson.error.message;
      }
    } catch (_e) {
      // Ignore parse error
    }
    throw new Error(errMsg);
  }

  const data = await resp.json();
  const audioBlock = (data.steps || [])
    .filter((s) => s.type === 'model_output')
    .flatMap((s) => s.content || [])
    .filter((c) => c.type === 'audio' && c.data)
    .pop();

  if (!audioBlock || !audioBlock.data) {
    throw new Error('No audio returned from Gemini TTS');
  }

  return {
    base64: audioBlock.data,
    mimeType: audioBlock.mime_type || 'audio/wav'
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'SR_GEMINI_TTS') return false;

  synthesizeWithGemini({
    apiKey: msg.apiKey,
    text: msg.text,
    voice: msg.voice
  })
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: err.message || 'TTS request failed' }));

  return true; // Keep message channel open for async response
});
