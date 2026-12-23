import { RATS, type RatEntry } from '../content';
import type { ScheduleSpec } from '../core/schedules';
import { Sound } from './audio';
import { AutoPlayer } from './auto';
import { SpeedChoice, type Flow } from './flow';
import { lang, pickLang, setLang, t } from './i18n';
import { LIVRE, MISSIONS } from './missions';
import { drawRatPreview, drawRecord, H, Renderer, W, type RatLook } from './render';
import { CHOICES, freshBrain, Sim, type Behavior, type BarMode, type Brain, type ClickReport } from './sim';
import { mountTicker } from './ticker';

const SPEEDS = [1, 2, 4, 8];
const CELEBRATION_MS = 2500;
/** No automático, mais tempo para ler o que a fase ensinou. */
const AUTO_CELEBRATION_MS = 5000;

const KEY_LANG = 'cs2:idioma';
const KEY_PROGRESS = 'cs2:progresso';
const KEY_RAT = 'cs2:rato';
const brainKey = (id: string): string => `cs2:cerebro:${id}`;

/** localStorage pode estar bloqueado; o jogo funciona sem ele, só não lembra. */
const store = {
  get<T>(key: string): T | null {
    try {
      const raw = localStorage.getItem(key);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  },
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* sem persistência */
    }
  },
  remove(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {
      /* sem persistência */
    }
  },
};

/** Emoji de cada comportamento: o jogador vê o que o rato faz sem ler. */
const EMOJI: Record<Behavior, string> = {
  explorar: '🐭',
  farejar: '👃',
  levantar: '🧍',
  limpar: '🧼',
  comedouro: '🔎',
  aproximar: '➡️',
  cheirarBarra: '👃',
  apoiar: '🐾',
  pressionar: '⬇️',
  comer: '😋',
};

/** Um botão só alterna o modo da barra: normal → automática → desativada. */
const BAR_NEXT: Record<BarMode, BarMode> = { normal: 'auto', auto: 'off', off: 'normal' };

/** Os nomes dos esquemas ficam em `i18n.ts`, na mesma ordem. */
const FREE_SCHEDULES: Array<ScheduleSpec | null> = [
  null,
  { kind: 'FR', n: 1 },
  { kind: 'FR', n: 5 },
  { kind: 'FR', n: 15 },
  { kind: 'VR', n: 5 },
  { kind: 'VI', ms: 10_000 },
  { kind: 'FI', ms: 15_000 },
  { kind: 'EXT' },
];

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const stars = (n: number): string => '★'.repeat(n) + '☆'.repeat(3 - n);

const lookOf = (rat: RatEntry): RatLook => ({
  pelagem: rat.visual.pelagem,
  cabelo: rat.visual.cabelo,
  acessorio: rat.visual.acessorio,
  estilo: rat.visual.estilo,
});

interface Progresso {
  estrelas: Record<string, number>;
  /** Quantas personalidades já foram liberadas, na ordem da lista de ratos. Uma por ciclo completo. */
  personalidades?: number;
}

function applyLang(): void {
  document.documentElement.lang = t().html;
  document.title = t().title;
  mountTicker();
}

export function startGame(root: HTMLElement): void {
  setLang(pickLang(location.search, store.get(KEY_LANG), navigator.language));
  applyLang();
  new Game(root).home();
}

class Game {
  private ratId: string;
  private progress: Progresso;
  private sound = new Sound();

  private sim: Sim | null = null;
  private flow: Flow | null = null;
  private renderer: Renderer | null = null;
  private recordCanvas: HTMLCanvasElement | null = null;
  private rafId = 0;
  private previewRaf = 0;
  private lastFrame: number | null = null;
  private seenEvents = 0;
  private lastPanel = 0;
  private paused = false;
  private wasCue = false;
  private celebrateUntil = 0;
  private tab: 'mente' | 'registro' = 'mente';
  /** Mente/registro começa aberto; lembra se o jogador fechou. */
  private detailsOpen = true;
  private speed = new SpeedChoice();
  /** Modo automático em curso; `null` quando é a pessoa que joga. */
  private auto: AutoPlayer | null = null;
  /** O rato em cena nasceu numa demonstração aberta pelo menu. */
  private demo = false;

  constructor(private readonly root: HTMLElement) {
    this.ratId = store.get<string>(KEY_RAT) ?? RATS[0].id;
    if (!RATS.some(r => r.id === this.ratId)) this.ratId = RATS[0].id;
    this.progress = store.get<Progresso>(KEY_PROGRESS) ?? { estrelas: {} };
    root.addEventListener('click', e => this.onClick(e));
    root.addEventListener('change', e => this.onChange(e));
    window.addEventListener('keydown', e => {
      const other = e.target instanceof HTMLSelectElement || (e.target instanceof HTMLButtonElement && e.target.dataset.action !== 'click');
      if (e.code === 'Space' && this.flow && !other) {
        e.preventDefault();
        this.studentClick();
      }
    });
  }

  private get rat(): RatEntry {
    return RATS.find(r => r.id === this.ratId) ?? RATS[0];
  }

  /** No começo os ratos são só visuais; a personalidade vem depois, um rato por ciclo completo. */
  private hasPersonality(rat: RatEntry): boolean {
    return RATS.indexOf(rat) < (this.progress.personalidades ?? 0);
  }

  private unlocked(index: number): boolean {
    return index === 0 || (this.progress.estrelas[MISSIONS[index - 1].id] ?? 0) > 0;
  }

  /** Primeira missão ainda não feita; se todas foram feitas, recomeça do início. */
  private nextIndex(): number {
    const i = MISSIONS.findIndex(m => !this.progress.estrelas[m.id]);
    return i === -1 ? 0 : i;
  }

  // ---------------- início: tudo numa tela, sem rolar ----------------

  home(): void {
    this.stop();
    this.auto = null;
    this.demo = false;
    this.paused = false;
    const total = Object.values(this.progress.estrelas).reduce((a, b) => a + b, 0);
    const started = total > 0;
    const missions = MISSIONS.map((m, i) => {
      const s = this.progress.estrelas[m.id] ?? 0;
      const open = this.unlocked(i);
      return `<button class="m-dot ${open ? '' : 'locked'} ${s ? 'done' : ''}" data-mission="${i}" ${open ? '' : 'disabled'} aria-label="${esc(t().missions[m.id].titulo)}">
        <span class="m-icon">${open ? m.icone : '🔒'}</span><span class="m-stars">${s ? stars(s) : ''}</span>
      </button>`;
    }).join('');
    const rats = RATS.map(
      r =>
        `<button class="rat-chip ${r.id === this.ratId ? 'on' : ''}" data-rat="${r.id}"><i style="background:${r.visual.pelagem}"></i>${esc(r.name)}${this.hasPersonality(r) ? ' ✨' : ''}</button>`,
    ).join('');
    const rat = this.rat;
    const words = ratText(rat);
    const personality = this.hasPersonality(rat)
      ? `<div class="traits">${words.jeito.map(j => `<span>${esc(j)}</span>`).join('')}</div>`
      : `<div class="traits locked"><span>${t().lockedTraits}</span></div>`;

    this.root.innerHTML = `
      <main class="home">
        <header class="title">
          ${this.langButton()}
          <h1>${t().title}</h1>
          <p class="aim">${t().goal}</p>
          <p>${t().howTo}</p>
        </header>
        <button class="btn play" data-action="play">${started ? t().resume : t().play}</button>
        <button class="btn auto" data-action="demo">${t().auto}<small>${t().autoSub}</small></button>
        <div class="m-row">${missions}</div>
        <p class="total">${total} / ${MISSIONS.length * 3} ★</p>
        <div class="rats">${rats}</div>
        <div class="rat-preview card">
          <canvas width="360" height="170" data-role="rat-preview" aria-label="${esc(this.rat.name)}"></canvas>
          <div class="rat-info">
            <strong>${esc(rat.name)}</strong>
            <small>${esc(words.papel)}</small>
            ${personality}
          </div>
        </div>
        <div class="home-links">
          <button class="link" data-action="free">${t().freeLab}</button>
          ${store.get<Brain>(brainKey(this.ratId)) ? `<button class="link" data-action="new-rat">${t().newRat}</button>` : ''}
        </div>
        <footer class="credits">${t().credits}</footer>
      </main>`;
    this.startPreview();
  }

  private langButton(): string {
    return `<button class="icon lang" data-action="lang" aria-label="${t().otherLangLabel}">${t().otherLang}</button>`;
  }

  /** Rato escolhido animado no menu, alternando comportamentos. */
  private startPreview(): void {
    cancelAnimationFrame(this.previewRaf);
    const canvas = this.root.querySelector<HTMLCanvasElement>('[data-role=rat-preview]');
    if (!canvas) return;
    const look = lookOf(this.rat);
    const tick = (now: number): void => {
      if (!canvas.isConnected) return;
      drawRatPreview(canvas, look, now);
      this.previewRaf = requestAnimationFrame(tick);
    };
    this.previewRaf = requestAnimationFrame(tick);
  }

  // ---------------- jogo ----------------

  private start(index: number, fresh = false): void {
    if (!this.sim) {
      const brain = (fresh ? null : store.get<Brain>(brainKey(this.ratId))) ?? freshBrain();
      const traits = this.hasPersonality(this.rat) ? this.rat.tracos : {};
      this.sim = new Sim(Math.floor(Math.random() * 1e9), brain, traits);
    }
    this.flow = index >= 0 ? this.speed.open(index, this.sim) : this.speed.open(-1, this.sim, LIVRE);
    this.celebrateUntil = 0;
    this.mountPlay();
  }

  private mountPlay(): void {
    const flow = this.flow;
    if (!flow) return;
    const m = flow.mission;
    const free = flow.index < 0;
    const trail = free
      ? `<span class="trail-free">${m.icone} ${esc(t().missions[m.id].titulo)}</span>`
      : MISSIONS.map((x, i) => `<span class="t-dot ${i === flow.index ? 'on' : i < flow.index ? 'past' : ''}">${x.icone}</span>`).join('');

    this.root.innerHTML = `
      <main class="game">
        <header class="bar">
          <button class="icon" data-action="home" aria-label="${t().back}">←</button>
          <div class="trail">${trail}</div>
          <button class="icon" data-action="sound" aria-label="${t().sound}">${this.sound.enabled ? '🔊' : '🔇'}</button>
          ${this.langButton()}
        </header>

        <div class="goal" ${free ? 'hidden' : ''}>
          <div class="steps" data-role="steps"></div>
          <div class="progress"><i data-role="goal-bar"></i></div>
        </div>

        <button class="btn auto compact" data-action="auto"></button>

        <div class="stage">
          <canvas width="${W}" height="${H}" data-role="canvas" aria-label="${t().box}"></canvas>
          <div class="hud"><span data-role="behavior"></span><span data-role="speed-badge"></span></div>
        </div>

        <p class="coach" data-role="coach" aria-live="polite"></p>

        <div class="action" data-role="action">
          ${m.cliqueManual
            ? `<button class="btn click" data-action="click" aria-label="${t().clickButton}">🔔</button>`
            : `<canvas class="mini-record" width="640" height="150" data-role="mini-record" aria-label="${t().record}"></canvas>`}
        </div>

        <div class="speedbar" data-role="speedbar">
          <button class="icon" data-action="pause" aria-label="${t().pause}">${this.paused ? '▶' : '⏸'}</button>
          <span class="speed-label">${t().speed}</span>
          ${SPEEDS.map(v => `<button class="pill" data-speed="${v}">${v}×</button>`).join('')}
          <button class="pill bar-mode" data-action="bar" aria-label="${t().barMode}">${t().bar[this.sim?.barMode ?? 'normal']}</button>
        </div>

        ${free ? this.freeControls() : ''}

        <details class="more" ${this.detailsOpen ? 'open' : ''}>
          <summary>${t().details}</summary>
          <nav class="tabs">
            <button data-tab="mente" class="${this.tab === 'mente' ? 'on' : ''}">${t().mind}</button>
            <button data-tab="registro" class="${this.tab === 'registro' ? 'on' : ''}">${t().recordTab}</button>
          </nav>
          <section class="panel" data-role="panel"></section>
        </details>

        <div class="modal hidden" data-role="modal"></div>
      </main>`;

    const canvas = this.root.querySelector<HTMLCanvasElement>('[data-role=canvas]');
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    this.renderer = new Renderer(ctx);
    // no automático, só o botão 🔔 assume o controle: rolar a tela por cima da caixa não conta
    canvas.addEventListener('pointerdown', () => {
      if (!this.auto) this.studentClick();
    });
    const details = this.root.querySelector<HTMLDetailsElement>('details.more');
    details?.addEventListener('toggle', () => (this.detailsOpen = details.open));
    this.recordCanvas = null;
    this.showAuto();
    this.seenEvents = this.sim?.events.length ?? 0;
    this.lastFrame = null;
    cancelAnimationFrame(this.rafId);
    this.rafId = requestAnimationFrame(this.frame);
  }

  private freeControls(): string {
    const sim = this.sim;
    const options = FREE_SCHEDULES.map(
      (spec, i) => `<option value="${i}" ${JSON.stringify(spec) === JSON.stringify(sim?.scheduleSpec ?? null) ? 'selected' : ''}>${t().schedules[i]}</option>`,
    ).join('');
    return `
      <div class="free">
        <label>⚙️<select data-field="schedule">${options}</select></label>
        <label>💡<select data-field="light">
          <option value="off" ${sim?.lightCycle === null ? 'selected' : ''}>${t().noLight}</option>
          <option value="on" ${sim?.lightCycle !== null ? 'selected' : ''}>${t().light}</option>
        </select></label>
      </div>`;
  }

  private frame = (now: number): void => {
    const flow = this.flow;
    const sim = this.sim;
    if (!flow || !sim || !this.renderer) return;
    if (!this.paused && this.lastFrame !== null) {
      const seconds = Math.min(0.25, (now - this.lastFrame) / 1000);
      flow.advance(seconds);
      const report = this.auto?.tick(flow, seconds);
      if (report) this.showClick(report);
    }
    this.lastFrame = now;
    this.handleEvents(now);
    this.renderer.draw(sim, lookOf(this.rat), now);
    this.updateHud(now);
    if (flow.result && this.celebrateUntil === 0) this.celebrate(now);
    if (this.celebrateUntil > 0 && now >= this.celebrateUntil && !flow.isLast) {
      this.next();
      return;
    }
    this.rafId = requestAnimationFrame(this.frame);
  };

  /** Sons e efeitos para eventos novos da simulação. */
  private handleEvents(now: number): void {
    const sim = this.sim;
    if (!sim || !this.renderer) return;
    for (; this.seenEvents < sim.events.length; this.seenEvents++) {
      const e = sim.events[this.seenEvents];
      if (e.kind === 'press') this.sound.press();
      else if (e.kind === 'click' && e.source === 'automatico') {
        this.sound.click();
        this.sound.pellet();
      } else if (e.kind === 'eat') this.renderer.burst(now, sim);
    }
  }

  private studentClick(): void {
    const flow = this.flow;
    if (!flow || flow.result) return;
    // tocar no botão principal assume o controle
    if (this.auto) {
      this.auto = null;
      this.showAuto();
    }
    const report = flow.click();
    if (report) this.showClick(report);
  }

  private showClick(report: ClickReport): void {
    const flow = this.flow;
    const sim = this.sim;
    if (!flow || !sim || !this.renderer) return;
    this.seenEvents = sim.events.length;
    this.sound.click();
    this.sound.pellet();
    const { text, color } = describe(report, flow.targets.length > 0 || !!flow.mission.etapas);
    this.renderer.float(text, color, performance.now(), sim);
  }

  private showAuto(): void {
    const button = this.root.querySelector<HTMLElement>('[data-action=auto]');
    if (!button) return;
    button.innerHTML = `<span>${this.auto ? t().autoOn : t().autoOff}<small>${this.auto ? t().autoOnSub : t().autoOffSub}</small></span><i class="switch"></i>`;
    button.setAttribute('aria-pressed', String(!!this.auto));
  }

  private updateHud(now: number): void {
    const flow = this.flow;
    const sim = this.sim;
    if (!flow || !sim) return;
    const q = <T extends Element>(sel: string): T | null => this.root.querySelector<T>(sel);
    const m = flow.mission;

    const behavior = q<HTMLElement>('[data-role=behavior]');
    if (behavior) behavior.textContent = `${EMOJI[sim.behavior]} ${t().behavior[sim.behavior]}`;
    const badge = q<HTMLElement>('[data-role=speed-badge]');
    if (badge) badge.textContent = flow.speed > 1 ? `⏩ ${flow.speed}×` : '';
    // a velocidade em uso fica marcada, seja a da fase, seja a escolhida pelo jogador
    this.root.querySelectorAll<HTMLElement>('[data-speed]').forEach(b => b.classList.toggle('on', Number(b.dataset.speed) === flow.speed));

    // uma frase: o que fazer agora, ou o que o automático está fazendo
    const coach = q<HTMLElement>('[data-role=coach]');
    const sentence = this.auto ? t().say[this.auto.sentence] : t().hint[m.etapas ? `${m.id}${flow.stepIndex}` : m.id];
    if (coach && coach.textContent !== sentence) coach.textContent = sentence;

    // etapas da modelagem em ícones; nas outras fases, só o ícone da fase
    const steps = q<HTMLElement>('[data-role=steps]');
    if (steps) {
      const html = m.etapas
        ? m.etapas.map((e, i) => `<span class="step ${i === flow.stepIndex ? 'on' : i < flow.stepIndex ? 'past' : ''}">${e.icone}</span>`).join('<span class="arrow">›</span>')
        : `<span class="step on">${m.icone}</span><span class="step-title">${esc(t().missions[m.id].titulo)}</span>`;
      if (steps.dataset.html !== html) {
        steps.innerHTML = html;
        steps.dataset.html = html;
      }
    }
    const bar = q<HTMLElement>('[data-role=goal-bar]');
    if (bar) {
      const p = flow.progress();
      bar.style.width = `${Math.min(100, (p.value / p.goal) * 100)}%`;
    }

    const button = q<HTMLButtonElement>('[data-action=click]');
    if (button) {
      const cue = flow.cue();
      button.classList.toggle('cue', cue);
      button.classList.toggle('strong', cue && flow.strongCue);
      button.classList.toggle('wait', !flow.canClick);
      if (cue && !this.wasCue && flow.strongCue) navigator.vibrate?.(40);
      this.wasCue = cue;
    }
    const mini = q<HTMLCanvasElement>('[data-role=mini-record]');
    if (mini) drawRecord(mini, sim, flow.startT, 60);

    if (now - this.lastPanel > 400) {
      this.lastPanel = now;
      this.renderPanel();
    }
  }

  private renderPanel(): void {
    const sim = this.sim;
    const flow = this.flow;
    const panel = this.root.querySelector<HTMLElement>('[data-role=panel]');
    const details = this.root.querySelector<HTMLDetailsElement>('details.more');
    if (!sim || !flow || !panel || !details?.open) return;
    if (this.tab === 'mente') {
      const w = sim.strengths();
      const total = CHOICES.reduce((sum, b) => sum + w[b], 0);
      const bars = CHOICES.map(b => {
        const pct = Math.round((w[b] / total) * 100);
        return `<div class="meter-row ${flow.targets.includes(b) ? 'target' : ''}"><span>${EMOJI[b]} ${esc(t().behavior[b])}</span><b><i style="width:${pct}%"></i></b><em>${pct}%</em></div>`;
      }).join('');
      panel.innerHTML = `${bars}
        <div class="meter-row special"><span>🔔 = 🍽️</span><b><i style="width:${Math.round(sim.vMag * 100)}%"></i></b><em>${Math.round(sim.vMag * 100)}%</em></div>
        <div class="meter-row special"><span>${t().hunger}</span><b><i style="width:${Math.round(sim.hunger * 100)}%"></i></b><em>${Math.round(sim.hunger * 100)}%</em></div>`;
    } else {
      if (!this.recordCanvas || !panel.contains(this.recordCanvas)) {
        panel.innerHTML = '<canvas width="640" height="200" data-role="record"></canvas>';
        this.recordCanvas = panel.querySelector<HTMLCanvasElement>('[data-role=record]');
      }
      if (this.recordCanvas) drawRecord(this.recordCanvas, sim, flow.startT);
    }
  }

  private celebrate(now: number): void {
    const flow = this.flow;
    if (!flow?.result) return;
    const m = flow.mission;
    // o que o automático faz é demonstração: não dá estrela nem libera rato
    const demo = !!this.auto;
    if (!demo) {
      this.progress.estrelas[m.id] = Math.max(this.progress.estrelas[m.id] ?? 0, flow.result.stars);
      store.set(KEY_PROGRESS, this.progress);
      this.saveBrain();
    }
    const wait = demo ? AUTO_CELEBRATION_MS : CELEBRATION_MS;
    this.celebrateUntil = now + wait;
    const modal = this.root.querySelector<HTMLElement>('[data-role=modal]');
    if (!modal) return;
    // ciclo completo: libera a personalidade do próximo rato
    let unlockedRat: RatEntry | null = null;
    if (flow.isLast && !demo && MISSIONS.every(x => this.progress.estrelas[x.id])) {
      const count = this.progress.personalidades ?? 0;
      if (count < RATS.length) {
        unlockedRat = RATS[count];
        this.progress.personalidades = count + 1;
        store.set(KEY_PROGRESS, this.progress);
      }
    }
    const unlockedHtml = unlockedRat
      ? `<div class="unlock"><span>🔓 ${esc(unlockedRat.name)}</span><small>${ratText(unlockedRat).jeito.map(esc).join(' · ')}</small></div>`
      : '';
    const total = Object.values(this.progress.estrelas).reduce((a, b) => a + b, 0);
    const licao = esc(t().missions[m.id].licao);
    const starsHtml = demo ? '' : `<div class="big-stars">${stars(flow.result.stars)}</div>`;
    modal.classList.remove('hidden');
    if (flow.isLast && demo) {
      modal.innerHTML = `<div class="done card">
          <div class="big">${m.icone}</div>
          <p>${licao}</p>
          <p><strong>${t().demoEnd}</strong></p>
          <div class="row"><button class="btn primary" data-action="play">${t().playMyself}</button><button class="btn" data-action="home">🏠</button></div>
        </div>`;
      return;
    }
    modal.innerHTML = flow.isLast
      ? `<div class="done card" data-action="home">
          <div class="big">🏆</div>
          ${starsHtml}
          <p>${licao}</p>
          <p class="total">${total} / ${MISSIONS.length * 3} ★</p>
          ${unlockedHtml}
          <div class="row"><button class="btn primary" data-action="free">${t().freeLab}</button><button class="btn" data-action="home">🏠</button></div>
        </div>`
      : `<div class="done card" data-action="next">
          <div class="big">${m.icone}</div>
          ${starsHtml}
          <p>${licao}</p>
          <div class="countdown"><i style="animation-duration:${wait}ms"></i></div>
        </div>`;
  }

  private next(): void {
    const flow = this.flow;
    if (!flow) return;
    this.start(flow.index + 1);
  }

  private saveBrain(): void {
    // a demonstração não mexe no rato salvo
    if (!this.sim || this.auto || (this.demo && store.get(brainKey(this.ratId)))) return;
    store.set(brainKey(this.ratId), this.sim.snapshot());
  }

  private stop(): void {
    cancelAnimationFrame(this.rafId);
    cancelAnimationFrame(this.previewRaf);
    if (this.sim) this.saveBrain();
    this.sim = null;
    this.flow = null;
    this.renderer = null;
    this.recordCanvas = null;
  }

  // ---------------- eventos ----------------

  private onClick(e: Event): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-action],[data-mission],[data-rat],[data-speed],[data-tab]');
    if (!el) return;
    if (el.dataset.mission !== undefined) {
      this.stop();
      this.start(Number(el.dataset.mission));
      return;
    }
    if (el.dataset.rat) {
      this.ratId = el.dataset.rat;
      store.set(KEY_RAT, this.ratId);
      this.home();
      return;
    }
    if (el.dataset.speed && this.flow) {
      this.speed.choose(Number(el.dataset.speed), this.flow);
      // escolher velocidade com o jogo pausado também volta a rodar
      this.paused = false;
      const pause = this.root.querySelector('[data-action=pause]');
      if (pause) pause.textContent = '⏸';
      return;
    }
    if (el.dataset.tab) {
      this.tab = el.dataset.tab as 'mente' | 'registro';
      this.root.querySelectorAll<HTMLElement>('[data-tab]').forEach(b => b.classList.toggle('on', b === el));
      this.recordCanvas = null;
      this.renderPanel();
      return;
    }
    switch (el.dataset.action) {
      case 'play':
        this.stop();
        this.auto = null;
        this.demo = false;
        this.start(this.nextIndex());
        break;
      case 'demo':
        this.stop();
        this.auto = new AutoPlayer();
        this.demo = true;
        this.start(0, true);
        break;
      case 'auto':
        if (this.auto) this.auto = null;
        else {
          this.saveBrain();
          this.auto = new AutoPlayer();
          this.paused = false;
          const pause = this.root.querySelector('[data-action=pause]');
          if (pause) pause.textContent = '⏸';
        }
        this.showAuto();
        break;
      case 'lang': {
        setLang(lang() === 'pt' ? 'en' : 'pt');
        store.set(KEY_LANG, lang());
        const url = new URL(location.href);
        if (url.searchParams.has('lang')) {
          url.searchParams.set('lang', lang());
          history.replaceState(null, '', url);
        }
        applyLang();
        if (this.flow) this.mountPlay();
        else this.home();
        break;
      }
      case 'free':
        this.auto = null;
        this.stop();
        this.start(-1);
        break;
      case 'click':
        this.studentClick();
        break;
      case 'next':
        this.next();
        break;
      case 'home':
        this.home();
        break;
      case 'bar': {
        const sim = this.sim;
        if (!sim) break;
        sim.barMode = BAR_NEXT[sim.barMode];
        el.textContent = t().bar[sim.barMode];
        break;
      }
      case 'pause':
        this.paused = !this.paused;
        el.textContent = this.paused ? '▶' : '⏸';
        break;
      case 'sound':
        this.sound.enabled = !this.sound.enabled;
        el.textContent = this.sound.enabled ? '🔊' : '🔇';
        break;
      case 'new-rat':
        store.remove(brainKey(this.ratId));
        this.progress = { estrelas: {} };
        store.set(KEY_PROGRESS, this.progress);
        this.home();
        break;
    }
  }

  private onChange(e: Event): void {
    const el = e.target as HTMLSelectElement;
    const sim = this.sim;
    if (!sim) return;
    if (el.dataset.field === 'schedule') sim.setSchedule(FREE_SCHEDULES[Number(el.value)]);
    if (el.dataset.field === 'light') sim.setLightCycle(el.value === 'on' ? 20 : null);
  }
}

const ratText = (rat: RatEntry): { papel: string; jeito: string[] } => (lang() === 'pt' ? rat : rat.en);

/** Texto curto do que o clique fez, para aparecer em cima do rato. */
function describe(report: ClickReport, scoring: boolean): { text: string; color: string } {
  const what = `${EMOJI[report.reinforced]} ${t().behavior[report.reinforced]}`;
  // primeiro clique de um rato novo: clique e comida ainda se associando
  if (report.quality === 'sem-efeito') return { text: '🔔…😋', color: '#64748b' };
  if (!scoring) return { text: `+ ${what}`, color: '#7c3aed' };
  if (report.points === 0) return { text: `😬 ${what}`, color: '#ea580c' };
  if (report.quality === 'perfeito') return { text: `✨ ${what}`, color: '#15803d' };
  return { text: `👍 ${what}`, color: '#0d9488' };
}
