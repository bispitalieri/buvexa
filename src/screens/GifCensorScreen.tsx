import {useCallback, useEffect, useId, useRef, useState, type PointerEvent} from 'react';
import {readFile} from '@tauri-apps/plugin-fs';
import {faArrowRotateLeft, faEyeSlash, faTrash, faXmark} from '@fortawesome/free-solid-svg-icons';
import {FontAwesomeIcon} from '@fortawesome/react-fontawesome';
import {useTranslation} from 'react-i18next';
import {useAppSettings} from '@/providers/SettingsProvider';
import {DropZone} from '@/components/DropZone';
import {TooltipText} from '@/components/TooltipText';
import {formatBytes} from '@/lib/format';
import {parseGifMetadata} from '@/lib/gif';
import {useJobProgress} from '@/hooks/useJobProgress';
import {enqueueGifCensor, type GifCensorMode, type GifCensorRect, type JobUpdate} from '@/lib/media';
import {registerJobNotificationTarget} from '@/lib/notifications';
import {getBasename, getFileExtension, removeFileExtension} from '@/lib/fileUtils';
import {StickyActionBar} from "@/components/StickyActionBar";

type GifPreview = {
  path: string;
  name: string;
  url: string;
  width: number;
  height: number;
  frameDelaysMs: number[];
  loopCount: number | null;
  sizeBytes: number;
};
type CensorStatus = 'ready' | 'running' | 'completed' | 'failed';
type Point = {x: number; y: number};

const GIF_EXTENSIONS = ['gif'];
const MAX_REGIONS = 100;

function pointOnImage(event: PointerEvent<HTMLDivElement>, image: HTMLImageElement): Point {
  const bounds = image.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return {x: 0, y: 0};
  return {
    x: Math.max(0, Math.min(image.naturalWidth, (event.clientX - bounds.left) * image.naturalWidth / bounds.width)),
    y: Math.max(0, Math.min(image.naturalHeight, (event.clientY - bounds.top) * image.naturalHeight / bounds.height)),
  };
}

function rectangleBetween(start: Point, end: Point): GifCensorRect {
  const x = Math.floor(Math.min(start.x, end.x));
  const y = Math.floor(Math.min(start.y, end.y));
  return {
    x,
    y,
    width: Math.max(0, Math.ceil(Math.max(start.x, end.x)) - x),
    height: Math.max(0, Math.ceil(Math.max(start.y, end.y)) - y),
  };
}

function outputForCensor(path: string) {
  return `${removeFileExtension(path)}-censored.gif`;
}

type PixelatedPreviewProps = {
  src: string;
  imageWidth: number;
  imageHeight: number;
  rect: GifCensorRect;
  pixelSize: number;
};

function PixelatedPreview({src, imageWidth, imageHeight, rect, pixelSize}: Readonly<PixelatedPreviewProps>) {
  const filterId = `gif-pixelate-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  if (rect.width <= 0 || rect.height <= 0) return null;

  const cell = Math.max(2, Math.round(pixelSize));
  const sample = cell % 2 === 0 ? 2 : 1;
  const radius = (cell - sample) / 2;
  const offsetX = Math.min(radius, Math.max(0, rect.width - sample));
  const offsetY = Math.min(radius, Math.max(0, rect.height - sample));

  return (
    <svg
      viewBox={`${rect.x} ${rect.y} ${rect.width} ${rect.height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      <defs>
        <filter
          id={filterId}
          filterUnits="userSpaceOnUse"
          primitiveUnits="userSpaceOnUse"
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          colorInterpolationFilters="sRGB"
        >
          <feFlood
            x={rect.x + offsetX}
            y={rect.y + offsetY}
            width={sample}
            height={sample}
            floodColor="#ffffff"
            result="sample"
          />
          <feComposite
            in="sample"
            in2="sample"
            operator="over"
            x={rect.x}
            y={rect.y}
            width={cell}
            height={cell}
            result="cell"
          />
          <feTile in="cell" result="cells"/>
          <feComposite in="SourceGraphic" in2="cells" operator="in" result="samples"/>
          <feMorphology in="samples" operator="dilate" radius={radius} result="pixels"/>
        </filter>
      </defs>
      <image
        href={src}
        x={0}
        y={0}
        width={imageWidth}
        height={imageHeight}
        preserveAspectRatio="none"
        filter={`url(#${filterId})`}
      />
    </svg>
  );
}

export function GifCensorScreen() {
  const {t} = useTranslation('gif-censor');
  const {settings} = useAppSettings();
  const [gif, setGif] = useState<GifPreview | null>(null);
  const [mode, setMode] = useState<GifCensorMode>('blur');
  const [blurRadius, setBlurRadius] = useState(12);
  const [pixelSize, setPixelSize] = useState(12);
  const [solidColor, setSolidColor] = useState('#000000');
  const [rectangles, setRectangles] = useState<GifCensorRect[]>([]);
  const [draft, setDraft] = useState<GifCensorRect | null>(null);
  const [isPlaying, setIsPlaying] = useState(true);
  const [previewReady, setPreviewReady] = useState(false);
  const [pausedPreview, setPausedPreview] = useState<string | null>(null);
  const [previewGeneration, setPreviewGeneration] = useState(0);
  const [currentFrame, setCurrentFrame] = useState(1);
  const [status, setStatus] = useState<CensorStatus>('ready');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [outputPath, setOutputPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);
  const dragStart = useRef<Point | null>(null);
  const elapsedBeforePlay = useRef(0);
  const animationStartedAt = useRef(0);
  const {registerJob, clearJobs} = useJobProgress();

  useEffect(() => {
    if (!gif?.url) return;
    return () => URL.revokeObjectURL(gif.url);
  }, [gif?.url]);

  useEffect(() => {
    if (!gif || !isPlaying || !previewReady) return;
    animationStartedAt.current = performance.now() - elapsedBeforePlay.current;
    const delays = gif.frameDelaysMs.map((delay) => Math.max(20, delay));
    const cycleDuration = delays.reduce((total, delay) => total + delay, 0);
    const totalPlaybackTime = gif.loopCount === 0
      ? Number.POSITIVE_INFINITY
      : cycleDuration * (gif.loopCount === null ? 1 : gif.loopCount + 1);
    const updateCurrentFrame = () => {
      const elapsed = Math.max(0, performance.now() - animationStartedAt.current);
      if (elapsed >= totalPlaybackTime) {
        setCurrentFrame(delays.length);
        setIsPlaying(false);
        return;
      }
      let frameTime = elapsed % cycleDuration;
      const frameIndex = delays.findIndex((delay) => {
        frameTime -= delay;
        return frameTime < 0;
      });
      setCurrentFrame(frameIndex < 0 ? 1 : frameIndex + 1);
    };
    updateCurrentFrame();
    const interval = window.setInterval(updateCurrentFrame, 50);
    return () => window.clearInterval(interval);
  }, [gif?.frameDelaysMs, gif?.path, isPlaying, previewGeneration, previewReady]);

  const applyUpdate = useCallback((update: JobUpdate, path: string) => {
    if (gif?.path !== path) return;
    setStatus(update.status);
    setProgress(update.progress);
    setError(update.error ?? null);
    if (update.outputPath) setOutputPath(update.outputPath);
  }, [gif?.path]);

  const addFiles = useCallback(async (paths: string[]) => {
    const path = paths[0];
    if (!path) return;
    if (getFileExtension(path) !== 'gif') {
      setError(t('unsupportedGif'));
      return;
    }

    setLoading(true);
    setError(null);
    setGif(null);
    setRectangles([]);
    setDraft(null);
    setOutputPath(null);
    setStatus('ready');
    setProgress(0);
    setIsPlaying(true);
    setPreviewReady(false);
    setPausedPreview(null);
    setCurrentFrame(1);
    elapsedBeforePlay.current = 0;
    animationStartedAt.current = performance.now();
    clearJobs();
    try {
      const bytes = await readFile(path);
      let metadata;
      try {
        metadata = parseGifMetadata(bytes);
      } catch {
        setError(t('invalidGif'));
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], {type: 'image/gif'}));
      setGif({path, name: getBasename(path), url, ...metadata});
    } catch (reason) {
      setError(t('previewError', {error: String(reason)}));
    } finally {
      setLoading(false);
    }
  }, [clearJobs, t]);

  const pauseAnimation = () => {
    const image = imageRef.current;
    if (!gif || !image || !isPlaying || !previewReady) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context || canvas.width === 0 || canvas.height === 0) {
        setError(t('pausePreviewError'));
        return;
      }
      context.drawImage(image, 0, 0);
      setPausedPreview(canvas.toDataURL('image/png'));
      elapsedBeforePlay.current = Math.max(0, performance.now() - animationStartedAt.current);
      setIsPlaying(false);
    } catch {
      setError(t('pausePreviewError'));
    }
  };

  const restartAnimation = () => {
    elapsedBeforePlay.current = 0;
    animationStartedAt.current = performance.now();
    setCurrentFrame(1);
    setPausedPreview(null);
    setPreviewReady(false);
    setIsPlaying(true);
    setPreviewGeneration((generation) => generation + 1);
    setError(null);
  };

  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!gif || !previewReady || !imageRef.current || event.button !== 0 || status === 'running') return;
    dragStart.current = pointOnImage(event, imageRef.current);
    setDraft(null);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current || !imageRef.current) return;
    setDraft(rectangleBetween(dragStart.current, pointOnImage(event, imageRef.current)));
  };

  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragStart.current || !imageRef.current) return;
    const selection = rectangleBetween(dragStart.current, pointOnImage(event, imageRef.current));
    dragStart.current = null;
    setDraft(null);
    if (selection.width < 1 || selection.height < 1) return;
    if (rectangles.length >= MAX_REGIONS) {
      setError(t('maxRegions'));
      return;
    }
    setRectangles((current) => [...current, selection]);
    setStatus('ready');
    setOutputPath(null);
    setError(null);
  };

  const cancelDrag = () => {
    dragStart.current = null;
    setDraft(null);
  };

  const censor = useCallback(async () => {
    if (!gif || rectangles.length === 0 || status === 'running') return;
    setStatus('running');
    setProgress(0);
    setError(null);
    setOutputPath(null);
    clearJobs();
    try {
      const id = await enqueueGifCensor({
        inputPath: gif.path,
        outputPath: outputForCensor(gif.path),
        mode,
        blurRadius,
        pixelSize,
        solidColor,
        rectangles,
        autoRenameOutputs: settings.general.autoRenameOutputs,
      });
      registerJobNotificationTarget(id, {route: '/gif-censor', sourcePath: gif.path});
      registerJob(id, (update) => applyUpdate(update, gif.path));
    } catch (reason) {
      setStatus('failed');
      setError(String(reason));
    }
  }, [applyUpdate, blurRadius, clearJobs, gif, mode, pixelSize, rectangles, registerJob, settings.general.autoRenameOutputs, solidColor, status]);

  const displayedRectangles = draft ? [...rectangles, draft] : rectangles;
  const hasGifDimensions = Boolean(gif && gif.width > 0 && gif.height > 0);
  const canPreview = hasGifDimensions && previewReady;
  const currentFrameDelay = gif?.frameDelaysMs[currentFrame - 1] ?? 0;

  const removeRectangle = (index: number) => {
    setRectangles((current) => current.filter((_, rectangleIndex) => rectangleIndex !== index));
    setStatus('ready');
    setOutputPath(null);
    setError(null);
  };

  return (
    <>
      <header className="mb-8">
        <h1 className="text-xl font-bold tracking-tight">{t('gifCensorTitle')}</h1>
        <p className="text-sm text-zinc-500">{t('description')}</p>
      </header>

      <DropZone onFiles={addFiles} allowedExtensions={GIF_EXTENSIONS} title={t('dropTitle')} description={t('dropDescription')}/>

      {loading && <p className="mt-4 text-sm text-zinc-400">{t('previewLoading')}</p>}
      {error && <p role="alert" className="mt-4 rounded-lg border border-red-900/60 bg-red-950/40 px-4 py-3 text-sm text-red-300">{error}</p>}

      {gif ? <section className="mt-6 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <TooltipText as="h2" className="truncate font-medium">{gif.name}</TooltipText>
            <p className="mt-1 text-xs text-zinc-500">
              {hasGifDimensions ? `${gif.width} × ${gif.height} px` : gif.path}
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs text-zinc-400">
            {t('mode')}
            <select
              value={mode}
              disabled={status === 'running'}
              onChange={(event) => {
                const nextMode = event.target.value;
                if (nextMode !== 'blur' && nextMode !== 'pixel' && nextMode !== 'solid') return;
                setMode(nextMode);
                setStatus('ready');
                setOutputPath(null);
                setError(null);
              }}
              className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-100"
            >
              <option value="blur">{t('modeBlur')}</option>
              <option value="pixel">{t('modePixel')}</option>
              <option value="solid">{t('modeSolid')}</option>
            </select>
          </label>
        </div>

        {mode === 'blur' && <label className="mb-4 flex flex-wrap items-center gap-3 text-sm text-zinc-300">
          <span>{t('blurRadius')}</span>
          <input
            type="range"
            min="1"
            max="30"
            value={blurRadius}
            disabled={status === 'running'}
            onChange={(event) => {
              setBlurRadius(Number(event.target.value));
              setStatus('ready');
              setOutputPath(null);
              setError(null);
            }}
            aria-label={t('blurRadius')}
            className="min-w-32 flex-1 accent-violet-500"
          />
          <span className="w-12 text-right text-xs text-zinc-400">{blurRadius}px</span>
        </label>}
        {mode === 'pixel' && <label className="mb-4 flex flex-wrap items-center gap-3 text-sm text-zinc-300">
          <span>{t('pixelSize')}</span>
          <input
            type="range"
            min="2"
            max="64"
            value={pixelSize}
            disabled={status === 'running'}
            onChange={(event) => {
              setPixelSize(Number(event.target.value));
              setStatus('ready');
              setOutputPath(null);
              setError(null);
            }}
            aria-label={t('pixelSize')}
            className="min-w-32 flex-1 accent-violet-500"
          />
          <span className="w-12 text-right text-xs text-zinc-400">{pixelSize}px</span>
        </label>}
        {mode === 'solid' && <label className="mb-4 flex items-center gap-3 text-sm text-zinc-300">
          <span>{t('solidColor')}</span>
          <input
            type="color"
            value={solidColor}
            disabled={status === 'running'}
            onChange={(event) => {
              setSolidColor(event.target.value.toUpperCase());
              setStatus('ready');
              setOutputPath(null);
              setError(null);
            }}
            aria-label={t('solidColor')}
            className="h-9 w-12 cursor-pointer rounded border border-zinc-700 bg-zinc-800 p-1 disabled:cursor-not-allowed"
          />
          <span className="text-xs text-zinc-400">{solidColor}</span>
        </label>}

        <section className="mb-4 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-medium text-zinc-200">{t('previewAnimation')}</h3>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={isPlaying}
                  disabled={!canPreview || status === 'running'}
                  onChange={(event) => event.target.checked ? restartAnimation() : pauseAnimation()}
                  className="accent-violet-500"
                />
                {t('gifAnimation')}
              </label>
              <button
                type="button"
                onClick={pauseAnimation}
                disabled={!isPlaying || !canPreview || status === 'running'}
                className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('pauseAnimation')}
              </button>
              <button
                type="button"
                onClick={restartAnimation}
                disabled={!canPreview || status === 'running'}
                className="rounded-lg border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('restartAnimation')}
              </button>
            </div>
          </div>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
            <div>
              <dt className="text-zinc-500">{t('totalFrames')}</dt>
              <dd className="mt-1 font-medium text-zinc-200">{gif.frameDelaysMs.length}</dd>
            </div>
            <div>
              <dt className="text-zinc-500">{t('currentFrame')}</dt>
              <dd className="mt-1 font-medium text-zinc-200">{currentFrame} / {gif.frameDelaysMs.length}</dd>
            </div>
            <div>
              <dt className="text-zinc-500">{t('frameDelay')}</dt>
              <dd className="mt-1 font-medium text-zinc-200">{t('frameDelayValue', {milliseconds: currentFrameDelay})}</dd>
            </div>
            <div>
              <dt className="text-zinc-500">{t('gifSize')}</dt>
              <dd className="mt-1 font-medium text-zinc-200">{formatBytes(gif.sizeBytes)}</dd>
            </div>
          </dl>
        </section>

        <div className="flex min-h-56 items-center justify-center overflow-auto rounded-xl bg-[linear-gradient(45deg,#18181b_25%,transparent_25%),linear-gradient(-45deg,#18181b_25%,transparent_25%),linear-gradient(45deg,transparent_75%,#18181b_75%),linear-gradient(-45deg,transparent_75%,#18181b_75%)] bg-size-[24px_24px] bg-position-[0_0,0_12px,12px_-12px,-12px_0] p-3">
          <div
            className={`relative inline-block max-w-full select-none ${status === 'running' ? 'cursor-wait' : 'cursor-crosshair touch-none'}`}
            role="group"
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={cancelDrag}
            aria-label={t('drawHint')}
          >
            <img
              key={`${gif.url}-${previewGeneration}-${pausedPreview ? 'paused' : 'playing'}`}
              ref={imageRef}
              src={pausedPreview ?? gif.url}
              alt={gif.name}
              draggable={false}
              onLoad={() => {
                const image = imageRef.current;
                if (!image) return;
                setPreviewReady(true);
                setGif((current) => current?.path === gif.path
                  ? {...current, width: image.naturalWidth, height: image.naturalHeight}
                  : current);
              }}
              onError={() => {
                setPreviewReady(false);
                setError(t('imageDecodeError'));
              }}
              className="block max-h-[55vh] max-w-full rounded-lg object-contain"
            />
            {hasGifDimensions && displayedRectangles.map((rect, index) => (
              <div
                key={`${rect.x}-${rect.y}-${rect.width}-${rect.height}-${index}`}
                className="pointer-events-none absolute overflow-visible outline outline-dashed outline-white shadow-[0_0_0_1px_rgba(0,0,0,0.7)]"
                style={{
                  left: `${rect.x / gif.width * 100}%`,
                  top: `${rect.y / gif.height * 100}%`,
                  width: `${rect.width / gif.width * 100}%`,
                  height: `${rect.height / gif.height * 100}%`,
                }}
              >
                <div
                  className="absolute inset-0 overflow-hidden"
                  style={{
                    backdropFilter: mode === 'blur' ? `blur(${blurRadius}px)` : undefined,
                    WebkitBackdropFilter: mode === 'blur' ? `blur(${blurRadius}px)` : undefined,
                    backgroundColor: mode === 'solid' ? solidColor : undefined,
                  }}
                >
                  {mode === 'pixel' && <PixelatedPreview
                    src={pausedPreview ?? gif.url}
                    imageWidth={gif.width}
                    imageHeight={gif.height}
                    rect={rect}
                    pixelSize={pixelSize}
                  />}
                </div>
                {index < rectangles.length && <button
                  type="button"
                  aria-label={t('removeRegion', {index: index + 1})}
                  onPointerDown={(event) => event.stopPropagation()}
                  onPointerUp={(event) => event.stopPropagation()}
                  onClick={() => removeRectangle(index)}
                  className="pointer-events-auto absolute -top-1 -right-1 grid h-2.5 w-2.5 place-items-center rounded-full border border-zinc-950 bg-red-600 text-white shadow hover:bg-red-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white cursor-pointer"
                >
                  <FontAwesomeIcon icon={faXmark} aria-hidden="true" className="h-1.5! w-1.5!"/>
                </button>}
              </div>
            ))}
          </div>
        </div>

        <StickyActionBar className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-zinc-400 whitespace-pre-line">
            {rectangles.length > 0 ? t('regionCount', {count: rectangles.length}) : t('drawHint')}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setRectangles((current) => current.slice(0, -1));
                setStatus('ready');
                setOutputPath(null);
                setError(null);
              }}
              disabled={rectangles.length === 0 || status === 'running'}
              aria-label={t('removeLast')}
              title={t('removeLast')}
              className="grid h-9 w-9 place-items-center rounded-lg border border-zinc-700 text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <FontAwesomeIcon icon={faArrowRotateLeft} aria-hidden="true" className="h-4 w-4"/>
            </button>
            <button
              type="button"
              onClick={() => {
                setRectangles([]);
                setStatus('ready');
                setOutputPath(null);
                setError(null);
              }}
              disabled={rectangles.length === 0 || status === 'running'}
              aria-label={t('clear')}
              title={t('clear')}
              className="grid h-9 w-9 place-items-center rounded-lg border border-zinc-700 text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <FontAwesomeIcon icon={faTrash} aria-hidden="true" className="h-4 w-4"/>
            </button>
            <button
              type="button"
              onClick={() => void censor()}
              disabled={rectangles.length === 0 || status === 'running' || !hasGifDimensions}
              aria-label={status === 'running' ? `${t('running')} · ${progress}%` : t('apply')}
              title={status === 'running' ? `${t('running')} · ${progress}%` : t('apply')}
              className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2 text-sm font-medium hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-40 text-white!"
            >
              <FontAwesomeIcon icon={faEyeSlash} aria-hidden="true" className="h-4 w-4"/>
              <span>{status === 'running' ? `${t('running')} · ${progress}%` : t('apply')}</span>
            </button>
          </div>
          {status === 'completed' && outputPath && <p className="mt-0 break-all rounded-lg border border-emerald-900/50 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-300 w-full">{t('saved')}: {outputPath}</p>}
        </StickyActionBar>
      </section> : <section className="mt-6 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 sm:p-5">
        <div className="flex min-h-56 items-center justify-center rounded-xl border border-dashed border-zinc-800 text-sm text-zinc-500 whitespace-pre-line">
          {t('drawHint')}
        </div>
      </section>}
    </>
  );
}
