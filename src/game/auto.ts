import type { Flow } from './flow';
import type { SayKey } from './i18n';
import type { ClickReport } from './sim';

/** Tempo de reação em segundos reais; encurta nas velocidades altas, para o clique não chegar atrasado. */
const REACT = 0.3;
const REACT_SIM = 0.4;
/** Quanto uma frase fica na tela antes de dar lugar à próxima, em segundos reais. */
const HOLD = 2;

/**
 * Modo automático: joga como o jogador simulado dos testes (espera o botão acender e toca depois de
 * reagir), mas sem distração nem toque por tédio, e diz em uma frase o que está acontecendo.
 */
export class AutoPlayer {
  private wait: number | null = null;
  private say: SayKey = 'waitFood';
  private sayLeft = 0;

  /** Chamar uma vez por quadro, depois de `flow.advance`. Devolve o clique dado, se houve. */
  tick(flow: Flow, seconds: number): ClickReport | null {
    this.sayLeft -= seconds;
    let report: ClickReport | null = null;
    if (!this.goodMoment(flow)) this.wait = null;
    else {
      this.wait = (this.wait ?? Math.min(REACT, REACT_SIM / flow.speed)) - seconds;
      if (this.wait <= 0) {
        this.wait = null;
        report = flow.click();
      }
    }
    if (report) this.speak(clickSentence(flow, report));
    else if (this.sayLeft <= 0 || flow.result) this.speak(sentence(flow));
    return report;
  }

  get sentence(): SayKey {
    return this.say;
  }

  private speak(key: SayKey): void {
    if (key === this.say && this.sayLeft > 0) return;
    this.say = key;
    this.sayLeft = HOLD;
  }

  private goodMoment(flow: Flow): boolean {
    if (flow.mission.deixa) return flow.cue() && flow.canClick;
    // laboratório livre sem esquema: primeiro pareia o clique, depois premia o que chega à barra
    const { sim } = flow;
    if (flow.index >= 0 || sim.scheduleSpec || !flow.canClick) return false;
    return sim.vMag < 0.7 || ['aproximar', 'cheirarBarra', 'apoiar', 'pressionar'].includes(sim.behavior);
  }
}

function clickSentence(flow: Flow, report: ClickReport): SayKey {
  if (flow.mission.id === 'clique') return report.quality === 'sem-efeito' ? 'pairing' : 'heard';
  switch (report.reinforced) {
    case 'aproximar':
      return 'nearLever';
    case 'cheirarBarra':
      return 'sniffed';
    case 'apoiar':
      return 'touched';
    case 'pressionar':
      return 'pressed';
    default:
      return flow.sim.x >= 0.55 ? 'nearLever' : 'did';
  }
}

function sentence(flow: Flow): SayKey {
  const { sim } = flow;
  if (flow.result) return 'done';
  switch (flow.mission.id) {
    case 'clique':
      return sim.behavior === 'comer' ? 'eating' : 'waitFood';
    case 'modelagem':
      return sim.behavior === 'comer' ? 'eating' : (`wait${Math.min(3, flow.stepIndex)}` as SayKey);
    case 'continuo':
      return 'crf';
    case 'razao':
      return 'fr';
    case 'extincao':
      return 'ext';
    case 'luz':
      return sim.light ? 'lightOn' : 'lightOff';
    default:
      return sim.behavior === 'comer' ? 'eating' : 'free';
  }
}
