import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { useCooldown } from './use-cooldown';

/** composable живёт в setup компонента: onUnmounted требует инстанс */
function withCooldown(): {
  cooldownSec: { value: number };
  startCooldown: (seconds: number) => void;
  unmount: () => void;
} {
  let exposed!: ReturnType<typeof useCooldown>;
  const wrapper = mount(
    defineComponent({
      setup() {
        exposed = useCooldown();
        return () => null;
      },
    }),
  );
  return { ...exposed, unmount: () => wrapper.unmount() };
}

describe('useCooldown (shared/lib)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('стартует с ceil секунды, но не меньше 1 — и тикает вниз до нуля', () => {
    const { cooldownSec, startCooldown } = withCooldown();

    startCooldown(3.2);
    expect(cooldownSec.value).toBe(4); // ceil(3.2)

    vi.advanceTimersByTime(4000);
    expect(cooldownSec.value).toBe(0);
  });

  it('дробная секунда не даёт нулевого старта — кнопка честно ждёт', () => {
    const { cooldownSec, startCooldown } = withCooldown();

    startCooldown(0.4);
    expect(cooldownSec.value).toBe(1);

    vi.advanceTimersByTime(1000);
    expect(cooldownSec.value).toBe(0);
  });

  it('по нулю таймер гасится: дальнейшие тики не уходят в минус', () => {
    const { cooldownSec, startCooldown } = withCooldown();

    startCooldown(1);
    vi.advanceTimersByTime(10_000);
    expect(cooldownSec.value).toBe(0);
  });

  it('перезапуск сбрасывает предыдущий отсчёт, таймеры не копятся', () => {
    const { cooldownSec, startCooldown } = withCooldown();

    startCooldown(30);
    startCooldown(2);
    // старый таймер дожал бы до 28 — новый отсчёт главнее
    vi.advanceTimersByTime(2000);
    expect(cooldownSec.value).toBe(0);
  });

  it('размонтирование компонента гасит таймер — тика после unmount нет', () => {
    const spy = vi.spyOn(globalThis, 'clearInterval');
    const { cooldownSec, startCooldown, unmount } = withCooldown();

    startCooldown(5);
    const callsBefore = spy.mock.calls.length;
    unmount();

    expect(spy.mock.calls.length).toBeGreaterThan(callsBefore);
    vi.advanceTimersByTime(10_000);
    expect(cooldownSec.value).toBe(5); // заморожен последним тиком до unmount
  });
});
