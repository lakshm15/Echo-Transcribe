import { useState, useEffect, useRef } from 'react';
import { Mic, MicOff, Copy, Trash2, Settings, History, Volume2, VolumeX, Sparkles, AlertCircle, Info, Key, CheckCircle2, ChevronDown, Globe, Headphones, RefreshCw } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { GoogleGenAI, Modality } from "@google/genai";

// Audio processing constants
const SAMPLE_RATE = 16000;

const LANGUAGES = [
  { label: "Auto-detect", value: "auto" },
  { label: "English (US)", value: "en-US" },
  { label: "English (UK)", value: "en-GB" },
  { label: "Spanish", value: "es-ES" },
  { label: "French", value: "fr-FR" },
  { label: "German", value: "de-DE" },
  { label: "Hindi", value: "hi-IN" },
  { label: "Kannada", value: "kn-IN" },
  { label: "Chinese (Simplified)", value: "zh-CN" },
  { label: "Japanese", value: "ja-JP" },
  { label: "Korean", value: "ko-KR" },
  { label: "Portuguese", value: "pt-BR" },
  { label: "Russian", value: "ru-RU" },
  { label: "Italian", value: "it-IT" },
];

// Extend window interface for AI Studio globals
declare global {
  interface Window {
    aistudio: {
      hasSelectedApiKey: () => Promise<boolean>;
      openSelectKey: () => Promise<void>;
    };
  }
}

interface SavedSession {
  id: string;
  timestamp: number;
  transcription: string[];
  language: string;
}

export default function App() {
  const [isRecording, setIsRecording] = useState(false);
  const [transcription, setTranscription] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('echo_current_transcription');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });
  const [history, setHistory] = useState<SavedSession[]>(() => {
    try {
      const saved = localStorage.getItem('echo_transcription_history');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });
  const [showHistory, setShowHistory] = useState(false);
  const [currentText, setCurrentText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isMuted, setIsMuted] = useState(true);
  const [volume, setVolume] = useState(0);
  const [micBoost, setMicBoost] = useState(1);
  const [debugInfo, setDebugInfo] = useState<string>("System Ready");
  const [hasApiKey, setHasApiKey] = useState<boolean>(true);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [selectedLanguage, setSelectedLanguage] = useState<string>("auto");
  const [showSettings, setShowSettings] = useState(false);
  const [trackStatus, setTrackStatus] = useState<string>("Unknown");
  const [lastMessage, setLastMessage] = useState<string>("");
  const [msgStats, setMsgStats] = useState({ text: 0, audio: 0, trans: 0 });
  const [micAmplitude, setMicAmplitude] = useState(0);
  const [lastMsgKeys, setLastMsgKeys] = useState<string>("");
  const [isSessionActive, setIsSessionActive] = useState(false);
  const isSessionActiveRef = useRef(false);
  const currentTextRef = useRef("");
  
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sessionRef = useRef<any>(null);
  const transcriptionEndRef = useRef<HTMLDivElement>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);

  // Check for API key and list devices on mount
  useEffect(() => {
    const init = async () => {
      if (window.aistudio) {
        const hasKey = await window.aistudio.hasSelectedApiKey();
        setHasApiKey(hasKey);
      }
      
      try {
        const initialStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = allDevices.filter(device => device.kind === 'audioinput');
        setDevices(audioInputs);
        if (audioInputs.length > 0) {
          setSelectedDeviceId(audioInputs[0].deviceId);
        }
        initialStream.getTracks().forEach(t => t.stop());
      } catch (err) {
        console.error("Initial device check failed:", err);
        setDebugInfo("Mic Permission Required");
      }
    };
    init();
  }, []);

  const handleSelectKey = async () => {
    if (window.aistudio) {
      await window.aistudio.openSelectKey();
      setHasApiKey(true);
    }
  };

  // Auto-scroll to bottom
  useEffect(() => {
    transcriptionEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcription, currentText]);

  const startRecording = async () => {
    if (!hasApiKey && window.aistudio) {
      setError("Please select an API key first.");
      await handleSelectKey();
      return;
    }

    try {
      setDebugInfo("Initializing Microphone...");
      setError(null);
      
      const constraints = {
        audio: {
          deviceId: selectedDeviceId ? { exact: selectedDeviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      streamRef.current = stream;
      
      const track = stream.getAudioTracks()[0];
      setTrackStatus(track.enabled ? (track.muted ? "MUTED BY OS" : "ACTIVE") : "DISABLED");
      
      track.onmute = () => setTrackStatus("MUTED BY OS");
      track.onunmute = () => setTrackStatus("ACTIVE");

      const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)({
        sampleRate: 16000,
        latencyHint: 'interactive',
      });
      
      if (audioContext.state === 'suspended') {
        await audioContext.resume();
      }
      audioContextRef.current = audioContext;

      const source = audioContext.createMediaStreamSource(stream);
      
      const gainNode = audioContext.createGain();
      gainNode.gain.value = micBoost;
      gainNodeRef.current = gainNode;
      
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      analyserRef.current = analyser;
      
      source.connect(gainNode);
      gainNode.connect(analyser);
      
      const silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      analyser.connect(silentGain);
      silentGain.connect(audioContext.destination);

      const bufferLength = analyser.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);
      const updateVolume = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteFrequencyData(dataArray);
        const average = dataArray.reduce((a, b) => a + b) / bufferLength;
        setVolume(average);
        animationFrameRef.current = requestAnimationFrame(updateVolume);
      };
      updateVolume();

      setDebugInfo("Connecting to AI...");
      const connectionTimeout = setTimeout(() => {
        if (!isSessionActiveRef.current) {
          setError("Connection timed out. Please check your internet and API key.");
          stopRecording();
        }
      }, 10000);

      const apiKey = process.env.API_KEY || process.env.GEMINI_API_KEY;
      
      if (!apiKey) {
        setError("API Key is missing. Please select one in the settings.");
        setDebugInfo("Error: Missing API Key");
        return;
      }

      const ai = new GoogleGenAI({ apiKey });
      
      const langLabel = LANGUAGES.find(l => l.value === selectedLanguage)?.label || "Auto-detect";
      const langInstruction = selectedLanguage === 'auto' 
        ? "Detect the language automatically." 
        : `The input language is ${langLabel}. Please transcribe exclusively in this language.`;

      const session = await ai.live.connect({
        model: "gemini-3.1-flash-live-preview",
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {
            // Explicitly enable transcription
          },
          outputAudioTranscription: {},
          systemInstruction: `Transcribe the user's speech accurately. ${langInstruction} Output the transcription as text. Do not respond or speak.`,
        },
        callbacks: {
          onopen: () => {
            clearTimeout(connectionTimeout);
            setDebugInfo("AI Connected. Listening...");
            setIsRecording(true);
            setIsSessionActive(true);
            isSessionActiveRef.current = true;
            console.log("Gemini Session Opened");
          },
          onmessage: (message: any) => {
            console.log("Gemini Message Received:", message);
            setLastMessage(JSON.stringify(message));
            
            // Extract keys for debugging
            const keys = Object.keys(message);
            if (message.serverContent) keys.push(...Object.keys(message.serverContent));
            setLastMsgKeys(keys.join(", "));
            
            // 1. Handle Input Transcription (User's speech)
            // Check all possible locations for transcription data
            const transcriptionData = 
              message.inputAudioTranscription || 
              message.inputTranscription || 
              message.serverContent?.inputAudioTranscription ||
              message.serverContent?.inputTranscription;
            
            if (transcriptionData) {
              const { text, isFinal } = transcriptionData;
              if (text !== undefined && (text.length > 0 || isFinal)) {
                setMsgStats(s => ({ ...s, trans: s.trans + 1 }));
                setCurrentText(text);
                currentTextRef.current = text;
              }
              if (isFinal) {
                const finalResult = text || currentTextRef.current;
                if (finalResult && finalResult.trim()) {
                  setTranscription(prev => [...prev, finalResult]);
                }
                setCurrentText("");
                currentTextRef.current = "";
              }
            }

            // 2. Handle Model Response (if any)
            if (message.serverContent?.modelTurn?.parts) {
              const parts = message.serverContent.modelTurn.parts;
              parts.forEach((p: any) => {
                if (p.text && p.text.trim()) {
                  setMsgStats(s => ({ ...s, text: s.text + 1 }));
                  setTranscription(prev => {
                    const last = prev[prev.length - 1];
                    if (last === p.text) return prev;
                    if (last && p.text.startsWith(last)) {
                      const newArr = [...prev];
                      newArr[newArr.length - 1] = p.text;
                      return newArr;
                    }
                    return [...prev, p.text];
                  });
                }
              });
            }
            
            // 3. Handle Turn Completion
            if (message.serverContent?.turnComplete) {
              setDebugInfo("Turn Complete");
              // Don't clear currentText here to avoid flickering
            }
          },
          onerror: (err: any) => {
            console.error("Gemini Error:", err);
            // Check for specific token limit error
            if (err?.message?.includes("max tokens")) {
              setError("AI reached its limit. Try speaking in shorter bursts.");
            } else {
              setError(`AI Error: ${err?.message || "Connection failed"}`);
            }
            stopRecording();
          },
          onclose: () => {
            setDebugInfo("Connection Closed");
            setIsRecording(false);
          }
        }
      });

      sessionRef.current = session;

      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        if (!isSessionActiveRef.current || !sessionRef.current) return;

        const inputData = e.inputBuffer.getChannelData(0);
        const pcmData = new Int16Array(inputData.length);
        let maxAmp = 0;
        
        for (let i = 0; i < inputData.length; i++) {
          const val = inputData[i];
          const absVal = Math.abs(val);
          if (absVal > maxAmp) maxAmp = absVal;
          pcmData[i] = Math.max(-1, Math.min(1, val)) * 0x7FFF;
        }
        
        setMicAmplitude(maxAmp);
        
        const uint8 = new Uint8Array(pcmData.buffer);
        let binary = '';
        const chunk = 8192;
        for (let i = 0; i < uint8.length; i += chunk) {
          const sub = uint8.subarray(i, i + chunk);
          binary += String.fromCharCode.apply(null, sub as any);
        }
        const base64Data = btoa(binary);
        
        try {
          sessionRef.current.sendRealtimeInput({
            audio: {
              data: base64Data,
              mimeType: `audio/pcm;rate=16000`
            }
          });
        } catch (err) {
          console.error("Failed to send audio:", err);
        }
      };

      gainNode.connect(processor);
      processor.connect(audioContext.destination);

    } catch (err) {
      console.error("Failed to start recording:", err);
      setError("Microphone error. Please check browser permissions.");
      setDebugInfo("Error: Mic Access Denied");
    }
  };

  const testAI = async () => {
    if (!sessionRef.current) {
      setError("Please click Record first to connect to AI.");
      return;
    }
    try {
      setDebugInfo("Sending Test Ping...");
      await sessionRef.current.sendRealtimeInput({
        text: "Hello AI, please transcribe this test message."
      });
    } catch (err) {
      setError("Failed to send test message.");
    }
  };

  const stopRecording = () => {
    setIsRecording(false);
    setIsSessionActive(false);
    isSessionActiveRef.current = false;
    setVolume(0);
    setDebugInfo("System Ready");
    setTrackStatus("Inactive");
    
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
    }

    if (sessionRef.current) {
      try { sessionRef.current.close(); } catch(e) {}
      sessionRef.current = null;
    }

    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }

    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }

    if (currentText.trim()) {
      setTranscription(prev => [...prev, currentText.trim()]);
      setCurrentText("");
    }
  };

  // Sync current transcription to localStorage
  useEffect(() => {
    localStorage.setItem('echo_current_transcription', JSON.stringify(transcription));
  }, [transcription]);

  // Sync history to localStorage
  useEffect(() => {
    localStorage.setItem('echo_transcription_history', JSON.stringify(history));
  }, [history]);

  const saveSession = () => {
    if (transcription.length === 0 && !currentText) return;
    
    const newSession: SavedSession = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      transcription: [...transcription, currentText].filter(Boolean),
      language: selectedLanguage
    };
    
    setHistory(prev => [newSession, ...prev]);
    setError(null);
    setDebugInfo("Session Saved to History");
  };

  const deleteHistoryItem = (id: string) => {
    setHistory(prev => prev.filter(item => item.id !== id));
  };

  const loadHistoryItem = (item: SavedSession) => {
    setTranscription(item.transcription);
    setSelectedLanguage(item.language);
    setShowHistory(false);
  };

  const clearHistory = () => {
    setTranscription([]);
    setCurrentText("");
    localStorage.removeItem('echo_current_transcription');
  };

  const [isMicEchoEnabled, setIsMicEchoEnabled] = useState(false);
  const echoGainRef = useRef<GainNode | null>(null);

  // Toggle Mic Echo for testing
  const toggleMicEcho = () => {
    if (!audioContextRef.current || !gainNodeRef.current) return;
    
    if (!isMicEchoEnabled) {
      const echoGain = audioContextRef.current.createGain();
      echoGain.gain.value = 0.1; // Low volume echo
      gainNodeRef.current.connect(echoGain);
      echoGain.connect(audioContextRef.current.destination);
      echoGainRef.current = echoGain;
      setIsMicEchoEnabled(true);
    } else {
      if (echoGainRef.current) {
        try {
          echoGainRef.current.disconnect();
        } catch (e) {}
        echoGainRef.current = null;
      }
      setIsMicEchoEnabled(false);
    }
  };

  const forceReset = () => {
    stopRecording();
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    setTranscription([]);
    setCurrentText("");
    setError(null);
    setDebugInfo("System Reset Complete");
  };

  const copyToClipboard = () => {
    const fullText = [...transcription, currentText].filter(Boolean).join("\n\n");
    if (fullText) {
      navigator.clipboard.writeText(fullText);
    }
  };

  // Update gain in real-time if recording
  useEffect(() => {
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.setTargetAtTime(micBoost, audioContextRef.current?.currentTime || 0, 0.1);
    }
  }, [micBoost]);

  return (
    <div className="min-h-screen flex flex-col bg-brand-bg text-white selection:bg-blue-500/30">
      {/* Header */}
      <header className="p-6 flex justify-between items-center border-b border-white/5 glass sticky top-0 z-10">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-blue-600 flex items-center justify-center shadow-lg shadow-blue-600/20">
            <Sparkles className="text-white w-6 h-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">EchoTranscribe</h1>
            <p className="text-xs text-gray-400 font-mono uppercase tracking-widest">Real-time AI Transcription</p>
          </div>
        </div>
        
        <div className="flex items-center gap-4">
          {!hasApiKey && (
            <button 
              onClick={handleSelectKey}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-500 text-[10px] font-bold hover:bg-amber-500/20 transition-all"
            >
              <Key size={12} />
              SELECT API KEY
            </button>
          )}
          <div className="hidden md:flex flex-col items-end">
            <div className="flex items-center gap-1.5 text-[10px] font-mono text-gray-400">
              <div className={`w-1.5 h-1.5 rounded-full ${isRecording ? 'bg-green-500 animate-pulse' : 'bg-gray-600'}`} />
              {debugInfo}
            </div>
          </div>
          <button 
            onClick={() => setShowSettings(!showSettings)}
            className={`p-2 rounded-lg transition-colors ${showSettings ? 'bg-white/10 text-white' : 'text-gray-400 hover:text-white'}`}
          >
            <Settings size={20} />
          </button>
        </div>
      </header>

      {/* Settings Panel */}
      <AnimatePresence>
        {showSettings && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden bg-white/5 border-b border-white/5"
          >
            <div className="max-w-4xl mx-auto p-6 flex flex-col gap-8">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                <div className="flex flex-col gap-3">
                  <label className="text-[10px] font-bold text-gray-500 uppercase tracking-widest flex items-center gap-2">
                    <Mic size={12} />
                    Audio Input Device
                  </label>
                  <div className="relative">
                    <select 
                      value={selectedDeviceId}
                      onChange={(e) => setSelectedDeviceId(e.target.value)}
                      className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm appearance-none focus:outline-none focus:border-blue-500/50 transition-all"
                    >
                      {devices.map(device => (
                        <option key={device.deviceId} value={device.deviceId} className="bg-brand-bg">
                          {device.label || `Microphone ${device.deviceId.slice(0, 5)}...`}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" size={16} />
                  </div>
                  <p className="text-[10px] text-gray-600">If your mic is silent, try selecting a different device.</p>
                </div>

                <div className="flex flex-col gap-3">
                  <label className="text-[10px] font-bold text-gray-500 uppercase tracking-widest flex items-center gap-2">
                    <Globe size={12} />
                    Transcription Language
                  </label>
                  <div className="relative">
                    <select 
                      value={selectedLanguage}
                      onChange={(e) => setSelectedLanguage(e.target.value)}
                      className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-sm appearance-none focus:outline-none focus:border-blue-500/50 transition-all"
                    >
                      {LANGUAGES.map(lang => (
                        <option key={lang.value} value={lang.value} className="bg-brand-bg">
                          {lang.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" size={16} />
                  </div>
                  <p className="text-[10px] text-gray-600">Selecting a specific language improves accuracy for that dialect.</p>
                </div>

                <div className="flex flex-col gap-3">
                  <label className="text-[10px] font-bold text-gray-500 uppercase tracking-widest flex items-center justify-between">
                    <span className="flex items-center gap-2"><Volume2 size={12} /> Mic Level & Boost</span>
                    <span className="text-blue-400">{micBoost.toFixed(1)}x</span>
                  </label>
                  <div className="h-4 bg-white/5 rounded-full overflow-hidden border border-white/5 relative">
                    <motion.div 
                      className="h-full bg-blue-500/50"
                      animate={{ width: `${Math.min(100, volume * 2)}%` }}
                      transition={{ type: 'spring', bounce: 0, duration: 0.1 }}
                    />
                    <div className="absolute inset-0 flex items-center justify-center text-[8px] font-bold text-white/20 uppercase tracking-tighter">
                      {volume > 1 ? 'Signal Detected' : 'No Signal'}
                    </div>
                  </div>
                  <input 
                    type="range" 
                    min="1" 
                    max="10" 
                    step="0.1" 
                    value={micBoost}
                    onChange={(e) => setMicBoost(parseFloat(e.target.value))}
                    className="w-full h-1.5 bg-white/10 rounded-lg appearance-none cursor-pointer accent-blue-500"
                  />
                  <p className="text-[10px] text-gray-600">Increase boost if the bar above doesn't move when you speak.</p>
                </div>
              </div>

              <div className="p-4 rounded-xl bg-blue-500/5 border border-blue-500/10">
                <h3 className="text-xs font-bold text-blue-400 uppercase tracking-widest mb-3 flex items-center gap-2">
                  <Info size={14} /> Troubleshooting
                </h3>
                <ul className="text-xs text-gray-400 space-y-2 list-disc pl-4">
                  <li>Ensure your browser has permission to access the microphone.</li>
                  <li>Check if your OS (Windows/Mac) has muted the microphone for this browser.</li>
                  <li>Try selecting a different device from the list above.</li>
                  <li>If the volume bar at the bottom stays flat, your mic is not sending audio.</li>
                  <li>Refresh the page if the AI session gets stuck.</li>
                </ul>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Content */}
      <main className="flex-1 max-w-4xl w-full mx-auto p-6 flex flex-col gap-6 overflow-hidden">
        {/* Transcription Area */}
        <div className="flex-1 glass rounded-2xl p-6 overflow-y-auto flex flex-col gap-4 relative min-h-[400px] shadow-2xl">
          {transcription.length === 0 && !currentText && !isRecording && (
            <div className="absolute inset-0 flex flex-col items-center justify-center text-gray-500 gap-4">
              <div className="w-20 h-20 rounded-full bg-white/5 flex items-center justify-center border border-white/5">
                <Mic size={32} className="opacity-20" />
              </div>
              <div className="text-center">
                <p className="text-sm font-medium text-gray-400">No transcription yet</p>
                <p className="text-xs text-gray-600 mt-1">Tap the record button to start speaking</p>
              </div>
            </div>
          )}

          <AnimatePresence mode="popLayout">
            {transcription.map((text, i) => (
              <motion.div
                key={i}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="p-5 rounded-2xl bg-white/5 border border-white/5 hover:border-white/10 transition-colors"
              >
                <p className="text-gray-200 leading-relaxed text-lg">{text}</p>
              </motion.div>
            ))}
          </AnimatePresence>

          {currentText && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              className="p-5 rounded-2xl bg-blue-500/5 border border-blue-500/20"
            >
              <p className="text-blue-100 leading-relaxed text-lg">
                {currentText}
                {isRecording && <span className="inline-block w-1.5 h-5 bg-blue-400 ml-1.5 animate-pulse rounded-full align-middle" />}
              </p>
            </motion.div>
          )}
          
          <div ref={transcriptionEndRef} />
        </div>

        {/* Debug Panel Section */}
        <div className="p-4 rounded-xl bg-black/40 border border-white/5 font-mono text-[10px] text-gray-500 space-y-1">
          <div className="flex justify-between">
            <span>MIC STATUS:</span>
            <span className={trackStatus === 'ACTIVE' ? 'text-green-500' : 'text-red-500'}>{trackStatus}</span>
          </div>
          <div className="flex justify-between">
            <span>CONTEXT:</span>
            <span className="text-blue-400 uppercase">{audioContextRef.current?.state || 'NONE'}</span>
          </div>
          <div className="flex justify-between">
            <span>AI SESSION:</span>
            <span className={isRecording ? 'text-green-500' : 'text-gray-600'}>{isRecording ? 'CONNECTED' : 'DISCONNECTED'}</span>
          </div>
          <div className="flex justify-between">
            <span>VOLUME:</span>
            <span className={volume > 5 ? 'text-blue-400' : 'text-gray-600'}>{volume.toFixed(1)}</span>
          </div>
          <div className="flex justify-between">
            <span>MIC AMP:</span>
            <span className={micAmplitude > 0.05 ? 'text-green-400' : 'text-red-400'}>{micAmplitude.toFixed(4)}</span>
          </div>
          <div className="flex justify-between">
            <span>MSG KEYS:</span>
            <span className="text-[8px] text-gray-400 truncate max-w-[150px]">{lastMsgKeys || "None"}</span>
          </div>
          <div className="flex justify-between border-t border-white/5 pt-1 mt-1">
            <span>MSG STATS:</span>
            <span className="text-[8px]">
              <span className="text-blue-400">TRANS: {msgStats.trans}</span> | 
              <span className="text-green-400"> TEXT: {msgStats.text}</span> | 
              <span className="text-amber-400"> AUDIO: {msgStats.audio}</span>
            </span>
          </div>
          <div className="flex justify-between">
            <span>API KEY:</span>
            <span className={hasApiKey ? 'text-green-500' : 'text-amber-500'}>{hasApiKey ? 'CONFIGURED' : 'MISSING'}</span>
          </div>
          <div className="pt-2 border-t border-white/5 mt-2">
            <span className="block mb-1 text-gray-600">LAST MESSAGE FROM AI:</span>
            <div className="bg-black/20 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all max-h-24 text-[9px] text-gray-400">
              {lastMessage || "Waiting for data..."}
            </div>
          </div>
          {isRecording && (
            <button 
              onClick={testAI}
              className="mt-2 w-full py-1.5 bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 rounded border border-blue-500/20 transition-all uppercase tracking-widest font-bold text-[9px]"
            >
              Send Test Ping (Check if AI responds)
            </button>
          )}
        </div>

        {/* Error Message */}
        <AnimatePresence>
          {error && (
            <motion.div 
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="bg-red-500/10 border border-red-500/20 text-red-400 p-4 rounded-xl text-sm flex items-center gap-3"
            >
              <AlertCircle size={18} />
              {error}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Controls */}
        <div className="flex items-center justify-between gap-4 p-5 glass rounded-3xl relative overflow-hidden">
          {/* Volume Visualizer Background */}
          {isRecording && (
            <div 
              className="absolute bottom-0 left-0 h-1 bg-blue-500/30 transition-all duration-75"
              style={{ width: `${Math.min(100, volume * 2.5)}%` }}
            />
          )}

          <div className="flex items-center gap-2">
            <button 
              onClick={clearHistory}
              disabled={transcription.length === 0 && !currentText}
              className="p-3.5 rounded-2xl hover:bg-white/5 text-gray-400 hover:text-red-400 disabled:opacity-20 disabled:cursor-not-allowed transition-all"
              title="Clear History"
            >
              <Trash2 size={22} />
            </button>
            <button 
              onClick={forceReset}
              className="p-3.5 rounded-2xl hover:bg-white/5 text-gray-400 hover:text-amber-400 transition-all"
              title="Force Reset System"
            >
              <RefreshCw size={22} />
            </button>
            <button 
              onClick={toggleMicEcho}
              className={`p-3.5 rounded-2xl transition-all ${isMicEchoEnabled ? 'bg-blue-500/20 text-blue-400' : 'hover:bg-white/5 text-gray-400 hover:text-blue-400'}`}
              title="Toggle Mic Echo (Test Local Audio)"
            >
              <Headphones size={22} />
            </button>
            <button 
              onClick={copyToClipboard}
              disabled={transcription.length === 0 && !currentText}
              className="p-3.5 rounded-2xl hover:bg-white/5 text-gray-400 hover:text-blue-400 disabled:opacity-20 disabled:cursor-not-allowed transition-all"
              title="Copy to Clipboard"
            >
              <Copy size={22} />
            </button>
          </div>

          <div className="relative">
            <AnimatePresence>
              {isRecording && (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 10 }}
                  className="absolute -top-14 left-1/2 -translate-x-1/2 flex items-center gap-2 bg-red-500 px-3 py-1 rounded-full shadow-lg shadow-red-500/20"
                >
                  <div className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  <span className="text-[10px] font-bold text-white uppercase tracking-widest">Recording</span>
                </motion.div>
              )}
            </AnimatePresence>
            
            <button
              onClick={isRecording ? stopRecording : startRecording}
              className={`
                w-24 h-24 rounded-full flex items-center justify-center transition-all duration-500 relative z-10
                ${isRecording 
                  ? 'bg-red-500 shadow-[0_0_50px_rgba(239,68,68,0.4)] scale-110' 
                  : 'bg-blue-600 hover:bg-blue-500 shadow-[0_0_30px_rgba(59,130,246,0.3)] hover:scale-105'
                }
              `}
            >
              {isRecording ? (
                <MicOff className="text-white w-10 h-10" />
              ) : (
                <Mic className="text-white w-10 h-10" />
              )}
              
              {isRecording && (
                <div 
                  className="absolute inset-0 rounded-full border-4 border-white/20 recording-pulse" 
                  style={{ animationDuration: `${Math.max(0.5, 2 - (volume/40))}s` }}
                />
              )}
            </button>
          </div>

          <div className="flex items-center gap-3">
            <button 
              onClick={() => setShowHistory(!showHistory)}
              className={`p-3.5 rounded-2xl transition-all ${showHistory ? 'bg-white/10 text-white' : 'text-gray-400 hover:text-white'}`}
              title="View History"
            >
              <History size={22} />
            </button>
            <div className="flex flex-col items-end">
              <span className="text-[10px] font-mono text-gray-500 uppercase tracking-widest">Status</span>
              <span className={`text-xs font-bold ${isRecording ? 'text-green-500' : 'text-gray-400'}`}>
                {isRecording ? "ACTIVE" : "STANDBY"}
              </span>
            </div>
          </div>
        </div>

        {/* History Sidebar */}
        <AnimatePresence>
          {showHistory && (
            <>
              <motion.div 
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setShowHistory(false)}
                className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40"
              />
              <motion.div
                initial={{ x: '100%' }}
                animate={{ x: 0 }}
                exit={{ x: '100%' }}
                transition={{ type: 'spring', damping: 25, stiffness: 200 }}
                className="fixed top-0 right-0 h-full w-full max-w-md bg-brand-bg border-l border-white/10 z-50 shadow-2xl flex flex-col"
              >
                <div className="p-6 border-b border-white/5 flex justify-between items-center glass">
                  <div>
                    <h2 className="text-xl font-bold">Transcription History</h2>
                    <p className="text-[10px] text-gray-500 uppercase tracking-widest font-mono">Saved Sessions</p>
                  </div>
                  <button 
                    onClick={() => setShowHistory(false)}
                    className="p-2 hover:bg-white/5 rounded-lg text-gray-400 hover:text-white transition-colors"
                  >
                    <ChevronDown className="rotate-[-90deg]" size={20} />
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto p-6 space-y-4">
                  {history.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center text-gray-500 gap-4 opacity-50">
                      <History size={48} />
                      <p className="text-sm">No saved sessions yet</p>
                    </div>
                  ) : (
                    history.map((item) => (
                      <div 
                        key={item.id}
                        className="group p-4 rounded-2xl bg-white/5 border border-white/5 hover:border-white/10 transition-all"
                      >
                        <div className="flex justify-between items-start mb-3">
                          <div>
                            <p className="text-xs font-bold text-blue-400">
                              {new Date(item.timestamp).toLocaleDateString()} {new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </p>
                            <p className="text-[10px] text-gray-500 uppercase tracking-tighter">
                              {LANGUAGES.find(l => l.value === item.language)?.label || item.language}
                            </p>
                          </div>
                          <div className="flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <button 
                              onClick={() => loadHistoryItem(item)}
                              className="p-1.5 hover:bg-blue-500/20 text-blue-400 rounded-lg transition-colors"
                              title="Restore Session"
                            >
                              <RefreshCw size={14} />
                            </button>
                            <button 
                              onClick={() => deleteHistoryItem(item.id)}
                              className="p-1.5 hover:bg-red-500/20 text-red-400 rounded-lg transition-colors"
                              title="Delete Session"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                        <p className="text-sm text-gray-300 line-clamp-3 italic">
                          {item.transcription[0] || "Empty session"}
                        </p>
                        {item.transcription.length > 1 && (
                          <p className="text-[10px] text-gray-500 mt-2">
                            + {item.transcription.length - 1} more segments
                          </p>
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div className="p-6 border-t border-white/5 glass">
                  <button 
                    onClick={saveSession}
                    disabled={transcription.length === 0 && !currentText}
                    className="w-full py-4 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-2xl font-bold flex items-center justify-center gap-2 transition-all shadow-lg shadow-blue-600/20"
                  >
                    <CheckCircle2 size={18} />
                    Save Current Session
                  </button>
                </div>
              </motion.div>
            </>
          )}
        </AnimatePresence>
      </main>

      {/* Debug Panel */}
      <div className="px-6 pb-4">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 p-3 glass rounded-xl border-white/5">
          <div className="flex items-center gap-2 text-[9px] text-gray-500 font-mono">
            <Info size={10} />
            <span>MIC: {volume > 1 ? <span className="text-green-500">SIGNAL DETECTED</span> : <span className="text-amber-500">SILENT</span>}</span>
          </div>
          <div className="flex items-center gap-2 text-[9px] text-gray-500 font-mono">
            <Volume2 size={10} className={trackStatus === 'ACTIVE' ? 'text-green-500' : 'text-amber-500'} />
            <span>TRACK: <span className={trackStatus === 'ACTIVE' ? 'text-green-500' : 'text-amber-500'}>{trackStatus}</span></span>
          </div>
          <div className="flex items-center gap-2 text-[9px] text-gray-500 font-mono">
            <CheckCircle2 size={10} className={hasApiKey ? 'text-green-500' : 'text-gray-600'} />
            <span>API KEY: {hasApiKey ? <span className="text-green-500">CONFIGURED</span> : <span className="text-red-500">MISSING</span>}</span>
          </div>
          <div className="flex items-center gap-2 text-[9px] text-gray-500 font-mono">
            <div className={`w-1.5 h-1.5 rounded-full ${sessionRef.current ? 'bg-blue-500' : 'bg-gray-700'}`} />
            <span>AI SESSION: {sessionRef.current ? 'CONNECTED' : 'IDLE'}</span>
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="p-6 pt-0 text-center">
        <div className="flex items-center justify-center gap-6 text-[10px] text-gray-600 font-mono uppercase tracking-[0.3em]">
          <span>Gemini 3.1 Flash Live</span>
          <span className="w-1 h-1 rounded-full bg-gray-800" />
          <span>Secure Stream</span>
          <span className="w-1 h-1 rounded-full bg-gray-800" />
          <span>v1.4.0</span>
        </div>
      </footer>
    </div>
  );
}
