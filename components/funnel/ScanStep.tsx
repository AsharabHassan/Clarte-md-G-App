'use client';

import { useEffect, useRef, useState } from 'react';
import NextImage from 'next/image';
import { Camera, Loader2, X } from 'lucide-react';
import { PROTOCOL_HERO } from '@/lib/funnel/product-images';
import { ACNE_GLOW, FUNNEL_AI_PROMPT } from '@/lib/funnel/offer';
import { pushFunnelEvent } from '@/lib/funnel/analytics';
import type { ZoneSource } from '@/lib/funnel/collage';
import { StarRating } from './StarRating';
import { Reviews } from './Reviews';
import { CaseStudies } from './CaseStudies';
import { DOCTOR_LINE } from '@/lib/funnel/evidence';
import type { ReviewCard, CaseStudy } from '@/lib/reviews/types';

export interface ScanResult {
  beforeUrl: string;      // data URL of the captured photo
  afterUrl: string | null; // AI projection data URL (null on AI failure)
  source: ZoneSource | null;
  aiSessionId?: string;
}

// Smaller, lighter upload = faster round-trip. 768px @ q0.72 is plenty for
// the model to read acne and still trims payload + latency vs 1024 @ q0.9.
const MAX_EDGE = 768;
const JPEG_QUALITY = 0.72;

/**
 * Grab the current video frame, downscale it to a compact JPEG, and return
 * both the base64 (no data: prefix) for the API and a data URL for preview.
 */
function captureFrameToBase64(video: HTMLVideoElement): { base64: string; objectUrl: string } {
  const w = video.videoWidth;
  const h = video.videoHeight;
  const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  return { base64: dataUrl.split(',')[1], objectUrl: dataUrl };
}

const STAGES = [
  'Uploading your photo…',
  'Mapping active breakouts…',
  'Reading skin texture & tone…',
  'Projecting your week 12 skin…',
  'Rendering your result…',
];

export function ScanStep({
  onComplete,
  reviews,
  caseStudies,
  aggregate,
}: {
  onComplete: (r: ScanResult) => void;
  reviews: ReviewCard[];
  caseStudies: CaseStudy[];
  aggregate: { avg: number; count: number };
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stageIdx, setStageIdx] = useState(0);
  const [progress, setProgress] = useState(0);
  const [preview, setPreview] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const stageTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const progressTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  function stopTimers() {
    if (stageTimer.current) clearInterval(stageTimer.current);
    if (progressTimer.current) clearInterval(progressTimer.current);
    stageTimer.current = null;
    progressTimer.current = null;
  }

  function stopCamera() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCameraOpen(false);
  }

  // Clear any running timers / live camera if the component unmounts.
  useEffect(() => {
    return () => {
      stopTimers();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  // Attach the live stream once the <video> is mounted in the overlay.
  useEffect(() => {
    if (cameraOpen && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      videoRef.current.play().catch(() => {});
    }
  }, [cameraOpen]);

  /** Open the live device camera (front-facing). No gallery / file fallback. */
  async function openCamera() {
    setErr(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setErr('Your browser does not support camera capture. Please try a different browser.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 1280 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOpen(true);
    } catch {
      setErr('We couldn’t access your camera. Please allow camera access in your browser and try again.');
    }
  }

  function startLoader() {
    setStageIdx(0);
    setProgress(0);
    stageTimer.current = setInterval(() => {
      setStageIdx((i) => Math.min(i + 1, STAGES.length - 1));
    }, 2200);
    // Ease toward 92% so the bar feels alive without ever "finishing" early.
    progressTimer.current = setInterval(() => {
      setProgress((p) => (p >= 92 ? 92 : p + Math.max(0.6, (92 - p) * 0.07)));
    }, 350);
  }

  /** Snap the current frame and run the analysis pipeline. */
  function capturePhoto() {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const { base64, objectUrl } = captureFrameToBase64(video);
    stopCamera();
    void runAnalysis(base64, objectUrl);
  }

  async function runAnalysis(base64: string, objectUrl: string) {
    setErr(null);
    setBusy(true);
    setPreview(objectUrl);
    pushFunnelEvent('scan_started');
    startLoader();
    try {
      const analyzeReq = fetch('/api/ai/analyze-skin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          image_base64: base64,
          mime_type: 'image/jpeg',
          concern: 'acne',
          consent: true,
        }),
      }).then((r) => r.json()).catch(() => null);

      const generateReq = fetch('/api/generate-after', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          image_base64: base64,
          mime_type: 'image/jpeg',
          concern: 'acne',
          prompt: FUNNEL_AI_PROMPT,
          bundle_slug: ACNE_GLOW.slug,
          quality: 'low', // funnel trades fidelity for speed
        }),
      }).then((r) => r.json()).catch(() => null);

      const [analyze, generate] = await Promise.all([analyzeReq, generateReq]);

      const source: ZoneSource | null =
        generate?.skin_map ?? (analyze?.analysis
          ? { primary_concerns: analyze.analysis.primary_concerns }
          : null);

      pushFunnelEvent('analysis_complete', { ai_ok: Boolean(generate?.image) });
      stopTimers();
      setProgress(100);
      // brief beat so the bar visibly reaches 100% before we transition
      await new Promise((r) => setTimeout(r, 280));
      setBusy(false);
      onComplete({
        beforeUrl: objectUrl,
        afterUrl: generate?.image ?? null,
        source,
        aiSessionId: generate?.ai_session_id ?? analyze?.ai_session_id,
      });
    } catch {
      stopTimers();
      setErr('Something went wrong reading your photo. Please try again in good, even light.');
      setBusy(false);
    }
  }

  return (
    <section className="funnel-scan">
      <h1 className="funnel-h1">See your skin in 12 weeks.</h1>
      <p className="funnel-sub">
        Take a selfie. Our dermatologist-trained AI maps your acne and projects your
        skin after the 12-week protocol — free, in seconds.
      </p>

      <div className="funnel-trustline">
        <StarRating avg={aggregate.avg} count={aggregate.count} />
        <span className="funnel-doctor funnel-doctor--inline">{DOCTOR_LINE}</span>
      </div>

      <div className="funnel-hero-img funnel-hero-img--scan">
        <NextImage
          src={PROTOCOL_HERO}
          alt="The Acne Glow Protocol"
          fill
          sizes="(max-width: 560px) 100vw, 560px"
          style={{ objectFit: 'cover' }}
          priority
        />
      </div>

      <button
        type="button"
        className="funnel-cta"
        disabled={busy || cameraOpen}
        onClick={openCamera}
      >
        {busy ? (
          <><Loader2 className="h-5 w-5 animate-spin" /> Analysing…</>
        ) : (
          <><Camera className="h-5 w-5" /> Take a photo</>
        )}
      </button>

      {err && <p className="funnel-error">{err}</p>}

      <CaseStudies cases={caseStudies} heading="Real 12-week before & afters" />

      <Reviews reviews={reviews} heading="What customers say" />

      {cameraOpen && (
        <div className="funnel-camera" role="dialog" aria-label="Camera">
          <div className="funnel-camera-frame">
            <video ref={videoRef} className="funnel-camera-video" autoPlay playsInline muted />
          </div>
          <p className="funnel-camera-hint">Center your face in good, even light.</p>
          <div className="funnel-camera-actions">
            <button type="button" className="funnel-camera-capture" onClick={capturePhoto}>
              <Camera className="h-5 w-5" /> Capture
            </button>
            <button type="button" className="funnel-camera-cancel" onClick={stopCamera} aria-label="Cancel">
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
      )}

      {busy && (
        <div className="funnel-loader" role="status" aria-live="polite">
          <div className="funnel-loader-card">
            <div className="funnel-scanframe">
              {preview ? (
                <img src={preview} alt="" className="funnel-scanimg" />
              ) : (
                <div className="funnel-scanimg funnel-scanimg--empty" />
              )}
              <div className="funnel-scanline" />
            </div>
            <p className="funnel-stage">{STAGES[stageIdx]}</p>
            <div className="funnel-progress">
              <span style={{ width: `${Math.round(progress)}%` }} />
            </div>
            <p className="funnel-loadhint">Usually about 10–15 seconds.</p>
          </div>
        </div>
      )}
    </section>
  );
}
