'use strict';

const obsidian = require('obsidian');

/** 변환 대상으로 볼 텍스트 확장자 */
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'text', 'srt', 'vtt']);

/** 휴리스틱 샘플 길이 */
const SAMPLE = 8192;

/**
 * 새 파일을 발견한 뒤 크기가 안정될 때까지 확인하는 간격(ms).
 * Resilio·Dropbox 같은 동기화 도구는 파일을 점진적으로 쓰므로,
 * 생성 직후 한 번만 보면 미완성 상태를 UTF-8 로 오판할 수 있다.
 */
const SETTLE_DELAYS = [150, 600, 2000, 6000, 15000, 40000];

/** 주기 점검 간격(ms). 이벤트를 놓친 파일을 뒤늦게라도 건져낸다. */
const SWEEP_INTERVAL = 3 * 60 * 1000;

/** 시작 스캔을 미루는 시간(ms). 앱 구동 직후의 혼잡을 피한다. */
const STARTUP_SWEEP_DELAY = 4000;

/** 이 크기를 넘는 텍스트 파일은 스캔에서 제외한다(전체를 메모리로 읽어야 하므로). */
const MAX_SCAN_BYTES = 16 * 1024 * 1024;

/** 스캔 도중 UI 를 양보하는 주기(파일 개수) */
const YIELD_EVERY = 25;

/** @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** 한글 음절 범위 (가-힣) */
function isHangul(code) {
  return code >= 0xac00 && code <= 0xd7a3;
}

/**
 * 주어진 인코딩으로 디코드를 시도하고 품질 지표를 반환한다.
 * @returns {{text:string, bad:number, hangul:number, len:number}|null}
 */
function tryDecode(bytes, enc) {
  try {
    const text = new TextDecoder(enc, { fatal: false }).decode(bytes);
    let bad = 0;
    let hangul = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 0xfffd) bad++;
      else if (isHangul(c)) hangul++;
    }
    return { text, bad, hangul, len: text.length };
  } catch (e) {
    return null;
  }
}

/**
 * raw 바이트에서 인코딩을 추정한다.
 * 반환: { enc, bom } — enc ∈ 'utf-8' | 'utf-16le' | 'utf-16be' | 'euc-kr' | 'unknown'
 * 참고: WHATWG의 'euc-kr' 디코더는 CP949/UHC(확장 완성형)까지 포함한다.
 */
function detectEncoding(bytes) {
  const n = bytes.length;
  if (n === 0) return { enc: 'utf-8', bom: false };

  // 1) BOM 우선
  if (n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { enc: 'utf-8', bom: true };
  }
  if (n >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { enc: 'utf-16le', bom: true };
  }
  if (n >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { enc: 'utf-16be', bom: true };
  }

  // 2) BOM 없음 → null 바이트 분포로 UTF-16 추정
  const limit = Math.min(n, SAMPLE);
  let evenZero = 0; // 짝수 인덱스의 0x00 (UTF-16BE: 상위바이트 먼저)
  let oddZero = 0;  // 홀수 인덱스의 0x00 (UTF-16LE)
  let zeros = 0;
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0x00) {
      zeros++;
      if (i % 2 === 0) evenZero++; else oddZero++;
    }
  }
  if (zeros > limit * 0.15) {
    if (evenZero > oddZero * 3) return { enc: 'utf-16be', bom: false };
    if (oddZero > evenZero * 3) return { enc: 'utf-16le', bom: false };
  }

  // 3) 유효한 UTF-8인가?
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { enc: 'utf-8', bom: false };
  } catch (e) {
    // 유효한 UTF-8이 아님 → 레거시 인코딩 시도
  }

  // 4) 레거시 한국어 인코딩 (EUC-KR / CP949 / UHC)
  const k = tryDecode(bytes, 'euc-kr');
  if (k && k.len > 0 && k.hangul > 0 && k.bad / k.len < 0.005) {
    return { enc: 'euc-kr', bom: false };
  }

  // 5) 판별 실패 — 함부로 변환하지 않음
  return { enc: 'unknown', bom: false };
}

/** 라벨 표시용 */
function encLabel(enc, bom) {
  const base = enc === 'euc-kr' ? 'EUC-KR/CP949' : enc.toUpperCase();
  return bom ? `${base} BOM` : base;
}

/** ArrayBuffer → Uint8Array */
function u8(buf) {
  return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
}

module.exports = class EncodingAutoFixPlugin extends obsidian.Plugin {
  async onload() {
    // 자체 변환으로 인한 재진입 방지용 경로 집합
    this._inFlight = new Set();

    // 쓰기가 끝나기를 기다리는 중인 경로 집합
    this._settling = new Set();

    // path → "mtime:size". 지난번과 같으면 파일을 다시 읽지 않는다.
    // 볼트가 git 으로 추적되는 경우가 많아 디스크에 영속화하지 않는다.
    this._seen = new Map();

    this._sweeping = false;
    this._unloaded = false;

    // 신규 생성 파일 자동 변환
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (file instanceof obsidian.TFile) this.watchIncoming(file);
      })
    );

    // 동기화 도구(Resilio 등)는 임시 파일로 받은 뒤 최종 이름으로 바꾼다.
    // 이때 오는 것은 create 가 아니라 rename 이므로 함께 들어야 놓치지 않는다.
    this.registerEvent(
      this.app.vault.on('rename', (file) => {
        if (file instanceof obsidian.TFile) this.watchIncoming(file);
      })
    );

    // 앱이 꺼져 있었거나 절전 중이라 이벤트를 놓친 파일을 시작 시 건져낸다.
    // 구동 직후는 앱이 바쁘므로 잠시 뒤로 미룬다.
    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(() => this.sweep(), STARTUP_SWEEP_DELAY);
    });

    // 그 뒤로도 주기적으로 변경분만 훑는다.
    this.registerInterval(window.setInterval(() => this.sweep(), SWEEP_INTERVAL));

    // 수동 명령: 현재 파일 강제 변환
    this.addCommand({
      id: 'fix-current-file-encoding',
      name: '현재 파일을 UTF-8로 변환 (Convert current file to UTF-8)',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.tryFix(file, { manual: true });
        return true;
      },
    });

    // 수동 명령: 볼트 전체 재검사
    this.addCommand({
      id: 'scan-vault-encoding',
      name: '볼트 전체 인코딩 검사 (Scan vault for non-UTF-8 files)',
      callback: () => this.sweep({ force: true, manual: true }),
    });
  }

  onunload() {
    // 대기 중인 타이머 콜백이 언로드 후 동작하지 않도록 표시한다.
    this._unloaded = true;
  }

  /**
   * 새로 들어온 파일을 쓰기가 끝날 때까지 지켜본 뒤 변환한다.
   * 동기화 중인 파일을 성급히 읽으면 미완성 내용을 UTF-8 로 오판할 수 있다.
   * @param {TFile} file
   */
  async watchIncoming(file) {
    const path = file.path;
    if (!TEXT_EXTS.has((file.extension || '').toLowerCase())) return;
    if (this._settling.has(path)) return;

    this._settling.add(path);
    try {
      let lastSize = -1;
      for (const delay of SETTLE_DELAYS) {
        await sleep(delay);
        if (this._unloaded) return;

        const stat = await this.app.vault.adapter.stat(path);
        if (!stat) return; // 지워졌거나 이름이 다시 바뀌었다

        // 두 번 연속 같은 크기라야 쓰기가 끝난 것으로 본다.
        if (stat.size > 0 && stat.size === lastSize) {
          const target = this.app.vault.getAbstractFileByPath(path);
          if (target instanceof obsidian.TFile) await this.tryFix(target);
          return;
        }
        lastSize = stat.size;
      }
    } catch (e) {
      console.error('[encoding-autofix] watch failed for', path, e);
    } finally {
      this._settling.delete(path);
    }
  }

  /**
   * 볼트의 텍스트 파일을 훑어 이벤트에서 놓친 파일을 변환한다.
   * mtime·size 가 지난번과 같은 파일은 읽지 않으므로 반복 실행이 가볍다.
   * @param {{force?:boolean, manual?:boolean}} [opts]
   */
  async sweep(opts = {}) {
    if (this._sweeping || this._unloaded) return;
    this._sweeping = true;

    let fixed = 0;
    let checked = 0;
    try {
      const files = this.app.vault
        .getFiles()
        .filter((f) => TEXT_EXTS.has((f.extension || '').toLowerCase()));

      for (const file of files) {
        if (this._unloaded) return;

        const sig = `${file.stat.mtime}:${file.stat.size}`;
        if (!opts.force && this._seen.get(file.path) === sig) continue;

        if (file.stat.size > MAX_SCAN_BYTES) {
          this._seen.set(file.path, sig);
          continue;
        }

        checked++;
        if (await this.tryFix(file, { quiet: true })) fixed++;

        // 변환했다면 크기가 달라지므로 최신 값으로 기록한다.
        this._seen.set(file.path, `${file.stat.mtime}:${file.stat.size}`);

        if (checked % YIELD_EVERY === 0) await sleep(0);
      }

      this.prune();
    } catch (e) {
      console.error('[encoding-autofix] sweep failed', e);
    } finally {
      this._sweeping = false;
    }

    if (fixed > 0) {
      new obsidian.Notice(`✅ Encoding fixed: ${fixed} file(s) → UTF-8`, 6000);
    } else if (opts.manual) {
      new obsidian.Notice(`Scanned ${checked} file(s) — all clean`, 4000);
    }
  }

  /** 삭제된 파일 항목을 캐시에서 걷어낸다. */
  prune() {
    const alive = new Set(this.app.vault.getFiles().map((f) => f.path));
    for (const path of this._seen.keys()) {
      if (!alive.has(path)) this._seen.delete(path);
    }
  }

  /**
   * @param {TFile} file
   * @param {{manual?:boolean, quiet?:boolean}} [opts] manual 은 항상 알림, quiet 은 알림 억제
   * @returns {Promise<boolean>} 실제로 변환했으면 true
   */
  async tryFix(file, opts = {}) {
    const manual = opts.manual === true;
    const quiet = opts.quiet === true;

    if (!file || !(file instanceof obsidian.TFile)) return false;
    const ext = (file.extension || '').toLowerCase();
    if (!TEXT_EXTS.has(ext)) {
      if (manual) new obsidian.Notice(`Skipped: ${file.name} (not a text extension)`);
      return false;
    }
    if (this._inFlight.has(file.path)) return false;

    this._inFlight.add(file.path);
    try {
      const bytes = u8(await this.app.vault.readBinary(file));
      const { enc, bom } = detectEncoding(bytes);

      // 이미 깨끗한 UTF-8(BOM 없음) → 아무것도 안 함
      if (enc === 'utf-8' && !bom) {
        if (manual) new obsidian.Notice(`Already UTF-8: ${file.name}`);
        return false;
      }

      if (enc === 'unknown') {
        // 판별 실패는 손대지 않는다. 일괄 스캔 중이라면 알림 대신 콘솔에만 남긴다.
        if (quiet) {
          console.warn('[encoding-autofix] encoding not detected:', file.path);
        } else {
          new obsidian.Notice(
            `⚠️ ${file.name}: could not detect encoding. Left untouched — please convert manually.`,
            8000
          );
        }
        return false;
      }

      // 디코드 → UTF-8 텍스트로 재저장 (BOM 제거)
      let text = new TextDecoder(enc, { fatal: false }).decode(bytes);
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // 선행 BOM 제거

      await this.app.vault.modify(file, text);

      console.log(`[encoding-autofix] ${file.path}: ${encLabel(enc, bom)} → UTF-8`);
      if (!quiet) {
        new obsidian.Notice(`✅ Encoding fixed: ${file.name} (${encLabel(enc, bom)} → UTF-8)`, 5000);
      }
      return true;
    } catch (e) {
      console.error('[encoding-autofix] conversion failed for', file && file.path, e);
      if (manual) new obsidian.Notice(`Conversion failed: ${file.name} (see console)`);
      return false;
    } finally {
      // modify 가 디스크에 반영될 시간을 준 뒤 잠금 해제
      window.setTimeout(() => this._inFlight.delete(file.path), 500);
    }
  }
};

/* nosourcemap */