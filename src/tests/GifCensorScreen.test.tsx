import {beforeEach, describe, expect, it, vi} from 'vitest';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {GifCensorScreen} from '@/screens/GifCensorScreen';
import {enqueueGifCensor} from '@/lib/media';
import {readFile} from '@tauri-apps/plugin-fs';

const jobProgress = vi.hoisted(() => ({
  registerJob: vi.fn(),
  clearJobs: vi.fn(),
}));

const previewContext: Partial<CanvasRenderingContext2D> = {
  clearRect: vi.fn(),
  drawImage: vi.fn(),
  fillRect: vi.fn(),
  save: vi.fn(),
  beginPath: vi.fn(),
  rect: vi.fn(),
  clip: vi.fn(),
  restore: vi.fn(),
  imageSmoothingEnabled: true,
};

const twoFrameGif = Uint8Array.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x00, 0x00, 0x00,
  0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
  0x03, 0x01, 0x00, 0x00, 0x00,
  0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0x02, 0x02, 0x44, 0x01, 0x00,
  0x21, 0xf9, 0x04, 0x00, 0x05, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0x02, 0x02, 0x44, 0x01, 0x00,
  0x3b,
]);

vi.mock('@/components/DropZone', () => ({
  DropZone: ({onFiles}: {onFiles: (paths: string[]) => void}) => (
    <button type="button" onClick={() => onFiles(['/gifs/test.gif'])}>pickGif</button>
  ),
}));

vi.mock('@/lib/media', () => ({
  enqueueGifCensor: vi.fn().mockResolvedValue('job-1'),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
}));

vi.mock('@/providers/SettingsProvider', () => ({
  useAppSettings: () => ({settings: {general: {autoRenameOutputs: true}}}),
}));

vi.mock('@/hooks/useJobProgress', () => ({
  useJobProgress: () => jobProgress,
}));

vi.mock('@/lib/notifications', () => ({
  registerJobNotificationTarget: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => values
      ? `${key}:${Object.values(values).join(',')}`
      : key,
  }),
}));

describe('GifCensorScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    previewContext.filter = 'none';
    previewContext.fillStyle = '#000000';
    previewContext.imageSmoothingEnabled = true;
    vi.mocked(enqueueGifCensor).mockResolvedValue('job-1');
    vi.mocked(readFile).mockResolvedValue(twoFrameGif);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-gif');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      previewContext as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
  });

  it('submits multiple drawn areas with the selected effect', async () => {
    render(<GifCensorScreen/>);
    fireEvent.click(screen.getByRole('button', {name: 'pickGif'}));

    const image = await screen.findByAltText('test.gif');
    Object.defineProperties(image, {
      naturalWidth: {value: 320},
      naturalHeight: {value: 200},
    });
    fireEvent.load(image);
    expect(image).not.toHaveClass('invisible');

    const surface = screen.getByLabelText('drawHint');
    Object.defineProperty(surface, 'setPointerCapture', {value: vi.fn()});
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 320,
      bottom: 200,
      width: 320,
      height: 200,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    const draw = (startX: number, startY: number, endX: number, endY: number) => {
      fireEvent.pointerDown(surface, {button: 0, pointerId: 1, clientX: startX, clientY: startY});
      fireEvent.pointerMove(surface, {pointerId: 1, clientX: endX, clientY: endY});
      fireEvent.pointerUp(surface, {pointerId: 1, clientX: endX, clientY: endY});
    };
    draw(10, 20, 50, 50);
    draw(80, 60, 100, 80);
    expect(screen.getByLabelText('removeRegion:1').parentElement?.querySelector('div')).toHaveStyle({backdropFilter: 'blur(12px)'});
    expect(screen.getByText('totalFrames').nextElementSibling).toHaveTextContent('2');
    expect(screen.getByText('frameDelay').nextElementSibling).toHaveTextContent(/frameDelayValue:(100|50)/);
    expect(screen.getByText('gifSize').nextElementSibling).toHaveTextContent('85 B');
    const animationToggle = screen.getByRole('checkbox', {name: 'gifAnimation'});
    fireEvent.click(screen.getByRole('button', {name: 'pauseAnimation'}));
    expect(animationToggle).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', {name: 'restartAnimation'}));
    expect(animationToggle).toBeChecked();
    const restartedImage = screen.getByAltText('test.gif');
    Object.defineProperties(restartedImage, {
      naturalWidth: {value: 320},
      naturalHeight: {value: 200},
    });
    fireEvent.load(restartedImage);

    fireEvent.change(screen.getByRole('slider', {name: 'blurRadius'}), {target: {value: '17'}});
    await waitFor(() => expect(screen.getByLabelText('removeRegion:1').parentElement?.querySelector('div')).toHaveStyle({backdropFilter: 'blur(17px)'}));
    fireEvent.change(screen.getByRole('combobox', {name: 'mode'}), {target: {value: 'pixel'}});
    fireEvent.change(screen.getByRole('slider', {name: 'pixelSize'}), {target: {value: '6'}});
    const pixelRegion = screen.getByLabelText('removeRegion:1').parentElement;
    expect(pixelRegion?.querySelector('canvas')).toBeNull();
    const pixelSvg = pixelRegion?.querySelector('svg');
    expect(pixelSvg).toHaveAttribute('viewBox', '10 20 40 30');
    const pixelImage = pixelRegion?.querySelector('svg image');
    expect(pixelImage).toHaveAttribute('href', 'blob:test-gif');
    const pixelFilter = pixelRegion?.querySelector('filter');
    expect(pixelFilter).toHaveAttribute('filterUnits', 'userSpaceOnUse');
    expect(pixelFilter).toHaveAttribute('primitiveUnits', 'userSpaceOnUse');
    expect(pixelFilter).toHaveAttribute('x', '10');
    expect(pixelFilter).toHaveAttribute('y', '20');
    expect(pixelFilter).toHaveAttribute('width', '40');
    expect(pixelFilter).toHaveAttribute('height', '30');
    expect(pixelImage).toHaveAttribute('filter', `url(#${pixelFilter?.id})`);
    expect(pixelFilter?.querySelector('feComposite')).toHaveAttribute('width', '6');
    expect(pixelFilter?.querySelector('feMorphology')).toHaveAttribute('radius', '2');
    expect(pixelFilter?.querySelector('feFlood')).toHaveAttribute('x', '12');
    fireEvent.change(screen.getByRole('slider', {name: 'pixelSize'}), {target: {value: '12'}});
    expect(pixelFilter?.querySelector('feComposite')).toHaveAttribute('width', '12');
    expect(pixelFilter?.querySelector('feMorphology')).toHaveAttribute('radius', '5');
    expect(pixelFilter?.querySelector('feFlood')).toHaveAttribute('height', '2');
    fireEvent.change(screen.getByRole('slider', {name: 'pixelSize'}), {target: {value: '7'}});
    expect(pixelFilter?.querySelector('feMorphology')).toHaveAttribute('radius', '3');
    expect(pixelFilter?.querySelector('feFlood')).toHaveAttribute('width', '1');
    fireEvent.change(screen.getByRole('slider', {name: 'pixelSize'}), {target: {value: '12'}});
    fireEvent.change(screen.getByRole('combobox', {name: 'mode'}), {target: {value: 'solid'}});
    fireEvent.change(screen.getByLabelText('solidColor'), {target: {value: '#e52b50'}});
    await waitFor(() => expect(screen.getByLabelText('removeRegion:1').parentElement?.querySelector('div')).toHaveStyle({backgroundColor: '#E52B50'}));
    fireEvent.click(screen.getByRole('button', {name: 'removeRegion:1'}));
    expect(screen.getByLabelText('removeRegion:1').parentElement?.querySelector('div')).toHaveStyle({backgroundColor: '#E52B50'});
    expect(screen.getByLabelText('removeRegion:1').parentElement).toHaveClass('outline-dashed');
    expect(screen.getByLabelText('removeRegion:1').querySelector('svg')).toBeInTheDocument();

    for (const label of ['removeLast', 'clear']) {
      const iconButton = screen.getByRole('button', {name: label});
      expect(iconButton).toHaveAttribute('title', label);
      expect(iconButton.textContent).toBe('');
      expect(iconButton.querySelector('svg')).toBeInTheDocument();
    }
    const applyButton = screen.getByRole('button', {name: 'apply'});
    expect(applyButton).toHaveAttribute('title', 'apply');
    expect(applyButton.textContent).toBe('apply');
    expect(applyButton.querySelector('svg')).toBeInTheDocument();

    fireEvent.click(applyButton);

    await waitFor(() => {
      expect(enqueueGifCensor).toHaveBeenCalledWith({
        inputPath: '/gifs/test.gif',
        outputPath: '/gifs/test-censored.gif',
        mode: 'solid',
        blurRadius: 17,
        pixelSize: 12,
        solidColor: '#E52B50',
        rectangles: [
          {x: 80, y: 60, width: 20, height: 20},
        ],
        autoRenameOutputs: true,
      });
    });
    expect(jobProgress.registerJob).toHaveBeenCalledWith('job-1', expect.any(Function));
  });
});
