# Create repeatable, synthetic microphone files and label each filmstrip.
import json
import math
from pathlib import Path
import random
import struct
import subprocess
import sys
import wave

RATE = 48000


def speech(text):
    pcm = subprocess.check_output([
        'ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
        f'flite=voice=slt:text={text}', '-ac', '1', '-ar', str(RATE), '-f', 's16le', '-'])
    samples = struct.unpack(f'<{len(pcm)//2}h', pcm)
    # Keep quiet consonants. Remove only the synthesizer's leading/trailing pad.
    salient = [i for i, x in enumerate(samples) if abs(x) >= 100]
    lo, hi = max(0, salient[0] - 480), min(len(samples), salient[-1] + 481)
    peak = max(abs(x) for x in samples[lo:hi])
    return struct.pack(f'<{hi-lo}h', *(round(x * 20000 / peak) for x in samples[lo:hi]))


def make(where):
    def silence(ms):
        return bytes(2 * RATE * ms // 1000)

    rng = random.Random(34)
    cough = struct.pack('<8640h', *(round(rng.uniform(-1, 1) * 21000 * math.sin(math.pi * i / 8640)**0.65) for i in range(8640)))
    clear = speech('Tell me something interesting about the moon tonight.')
    interruption = speech('Actually stop and tell me about Saturn instead.')
    # Four seconds of a room: a fan's low rumble with mains hum, and two
    # clatters (a cup set down, a chair). No voice in it.
    low, room = 0.0, []
    for i in range(4 * RATE):
        low = 0.995 * low + rng.uniform(-1, 1) * 0.08
        x = 0.35 * low + 0.06 * math.sin(2 * math.pi * 120 * i / RATE)
        for at in (1.1, 2.7):
            k = i - int(at * RATE)
            if 0 <= k < RATE // 8:
                x += rng.uniform(-1, 1) * 0.55 * math.exp(-k / (RATE / 60))
        room.append(round(max(-1, min(1, x)) * 12000))
    noise = struct.pack(f'<{len(room)}h', *room)
    # A voice without words: the start of the interruption heard through a
    # wall (only its pitch and its rise and fall are left, below 250 Hz).
    # A steady hum will not do here: the browser's noise suppression takes
    # most of it away before the app hears it.
    low1 = low2 = low3 = 0.0
    keep = math.exp(-2 * math.pi * 250 / RATE)
    muffled = []
    for x in struct.unpack(f'<{len(interruption)//2}h', interruption)[:int(1.3 * RATE)]:
        low1 = keep * low1 + (1 - keep) * x
        low2 = keep * low2 + (1 - keep) * low1
        low3 = keep * low3 + (1 - keep) * low2
        muffled.append(low3)
    peak, edge = max(abs(x) for x in muffled), int(0.03 * RATE)
    murmur = struct.pack(f'<{len(muffled)}h', *(round(x * 20000 / peak * min(1, i / edge, (len(muffled) - i) / edge)) for i, x in enumerate(muffled)))
    cases = {
        'clear': [clear, 4750, clear],
        'long': [clear],
        'ordinary': [interruption],
        'hesitation': [speech('I would like to know'), 700, speech('why the moon looks so bright.')],
        'list': [speech('Milk bread and'), 700, speech('eggs.')],
        'overlap': [clear, 6350, interruption],
        'cough': [clear, 6350, cough],
        'approval': [clear, 4000, speech('Yes please go ahead.')],
        'disconnect': [clear],
        'tile': [clear, 3600, interruption],
        # With the reply's own sound fed back into the microphone as from a
        # loudspeaker (see voice-real-observe.mjs), for the whole call.
        'echo': [clear],
        # The second sound waits on the audio thread for actual playback.
        'echo-cough': [clear, 2800, cough],
        'echo-noise': [clear, 2800, noise],
        'echo-interrupt': [clear, 2800, interruption],
        'echo-murmur': [clear, 2800, murmur],
    }
    index = {}
    for name, segments in cases.items():
        pcm = silence(650)
        spans = []
        for part in segments:
            if isinstance(part, int):
                pcm += silence(part)
            else:
                start = len(pcm) / 2 / RATE * 1000
                pcm += part
                spans.append([round(start, 2), round(len(pcm) / 2 / RATE * 1000, 2)])
        with wave.open(str(where / f'{name}.wav'), 'wb') as f:
            f.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
            f.writeframes(pcm + silence(32000))
        index[name] = spans
    with wave.open(str(where / 'interruption.wav'), 'wb') as f:
        f.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
        f.writeframes(interruption)
    (where / 'spans.json').write_text(json.dumps(index, indent=2) + '\n')


def film(where):
    from PIL import Image, ImageDraw
    frames = sorted((where / 'frames').glob('*.png'))
    for group in range(0, len(frames), 45):
        batch = frames[group:group+45]
        width, height, cols = 320, 221, 5
        board = Image.new('RGB', (width*cols, height*math.ceil(len(batch)/cols)), '#151515')
        draw = ImageDraw.Draw(board)
        for i, file in enumerate(batch):
            with Image.open(file) as image:
                image.thumbnail((width-4, height-20))
                x, y = i % cols * width, i // cols * height
                board.paste(image, (x, y+17))
                draw.text((x+3, y+2), file.stem, fill='white')
        board.save(where / f'filmstrip{group//45+1}.png')


{'make': make, 'film': film}[sys.argv[1]](Path(sys.argv[2]))
