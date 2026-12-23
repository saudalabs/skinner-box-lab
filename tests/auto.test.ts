import { describe, expect, it } from 'vitest';
import { AutoPlayer } from '../src/game/auto';
import { Flow, SpeedChoice } from '../src/game/flow';
import { pickLang } from '../src/game/i18n';
import { LIVRE, MISSIONS } from '../src/game/missions';
import { Sim } from '../src/game/sim';

describe('velocidade', () => {
  it('a escolha do jogador continua valendo quando a fase muda', () => {
    const sim = new Sim(1);
    const speed = new SpeedChoice();
    const first = speed.open(0, sim);
    expect(first.speed).toBe(MISSIONS[0].velocidade);
    speed.choose(4, first);
    expect(first.speed).toBe(4);
    for (let i = 1; i < MISSIONS.length; i++) expect(speed.open(i, sim).speed).toBe(4);
  });

  it.each([1, 2, 4, 8])('em %i× a simulação anda isso mesmo', x => {
    let steps = 0;
    const sim = new Sim(1);
    const step = sim.step.bind(sim);
    sim.step = (dt: number) => { steps += dt; return step(dt); };
    const speed = new SpeedChoice();
    const flow = speed.open(-1, sim, LIVRE);
    speed.choose(x, flow);
    for (let i = 0; i < 300; i++) flow.advance(1 / 30);
    expect(steps).toBeCloseTo(10 * x, 0);
  });
});

describe('automático', () => {
  it.each([1, 2, 3, 4, 5])('completa o ciclo sozinho (semente %i)', seed => {
    const sim = new Sim(seed);
    const auto = new AutoPlayer();
    for (let i = 0; i < MISSIONS.length; i++) {
      const flow = new Flow(i, sim);
      while (!flow.result && flow.realElapsed < 180) {
        flow.advance(1 / 30);
        auto.tick(flow, 1 / 30);
      }
      expect(flow.result, MISSIONS[i].id).not.toBeNull();
    }
  });
});

describe('idioma', () => {
  it('?lang vale mais que a escolha salva, que vale mais que o navegador', () => {
    expect(pickLang('?lang=en', 'pt', 'pt-BR')).toBe('en');
    expect(pickLang('', 'en', 'pt-BR')).toBe('en');
    expect(pickLang('', null, 'pt-PT')).toBe('pt');
    expect(pickLang('', null, 'de-DE')).toBe('en');
  });
});
