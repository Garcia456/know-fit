import { useEffect, useRef } from 'react';

export interface WheelColumn {
  key: string;
  label: string;
  options: { value: string; label: string }[];
}

interface Props {
  columns: WheelColumn[];
  values: Record<string, string>;
  /** 未选择时滚轮停靠的位置；只影响视觉，不会把值变成已选择。 */
  defaultValues?: Record<string, string>;
  onChange: (key: string, value: string) => void;
  /** 内嵌在页面里时放大行高，并用近大远小/模糊表达距离。 */
  inline?: boolean;
}

const ROW_FALLBACK = 44;

/** 滚轮列：上下滚动 / 点选 / 方向键；滚到哪格就选中哪格。 */
export function WheelPicker({ columns, values, defaultValues, onChange, inline = false }: Props) {
  return (
    <div className={inline ? 'wheel wheel--inline' : 'wheel'}>
      {columns.map((col) => (
        <WheelColumnView
          key={col.key}
          column={col}
          value={values[col.key] ?? ''}
          defaultValue={defaultValues?.[col.key]}
          inline={inline}
          onChange={(v) => onChange(col.key, v)}
        />
      ))}
    </div>
  );
}

function WheelColumnView({
  column,
  value,
  defaultValue,
  inline,
  onChange,
}: {
  column: WheelColumn;
  value: string;
  defaultValue?: string;
  inline: boolean;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  /** 值来自滚动时不再往回纠偏，否则会和惯性滚动打架 */
  const fromScroll = useRef(false);
  const ignoreScrollUntil = useRef(0);
  const frame = useRef(0);
  const optionsRef = useRef(column.options);
  optionsRef.current = column.options;
  const selectedIndex = column.options.findIndex((o) => o.value === value);
  // 未选择时仍以中间格定位，但不把中间格伪装成已选中。
  const defaultValueIndex = defaultValue
    ? column.options.findIndex((o) => o.value === defaultValue)
    : -1;
  const focusedIndex =
    selectedIndex >= 0
      ? selectedIndex
      : defaultValueIndex >= 0
        ? defaultValueIndex
        : Math.floor(column.options.length / 2);

  useEffect(() => {
    if (fromScroll.current) {
      fromScroll.current = false;
      return;
    }
    const host = ref.current;
    if (!host) return;
    // 行号 × 行高定位：弹层的缩放动画会把 getBoundingClientRect 一起缩小
    const index = optionsRef.current.findIndex((o) => o.value === (value || defaultValue));
    if (index < 0) return;
    const row = host.querySelector<HTMLElement>('.wheel__opt')?.offsetHeight || ROW_FALLBACK;
    const target = index * row;
    if (Math.abs(host.scrollTop - target) < 1) return;
    // 点选后由代码定位时，不要把自己触发的滚动再当成用户滚动。
    ignoreScrollUntil.current = performance.now() + 180;
    host.scrollTop = target;
  }, [value, defaultValue]);

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function handleScroll() {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const host = ref.current;
      if (!host || performance.now() < ignoreScrollUntil.current) return;
      const row = host.querySelector<HTMLElement>('.wheel__opt')?.offsetHeight || ROW_FALLBACK;
      const at = Math.round(host.scrollTop / row);
      const opt = column.options[Math.min(column.options.length - 1, Math.max(0, at))];
      if (opt && opt.value !== value) {
        fromScroll.current = true;
        onChange(opt.value);
      }
    });
  }

  function step(delta: number) {
    const at = column.options.findIndex((o) => o.value === value);
    const next = column.options[Math.min(column.options.length - 1, Math.max(0, at + delta))];
    if (next) onChange(next.value);
  }

  return (
    <div
      ref={ref}
      className="wheel__col"
      role="listbox"
      aria-label={column.label}
      tabIndex={0}
      onScroll={handleScroll}
      onKeyDown={(e) => {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          step(-1);
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          step(1);
        }
      }}
    >
      {column.options.map((opt, index) => {
        const distance = Math.abs(index - focusedIndex);
        const distanceClass = !inline
          ? ''
          : distance === 0
            ? ' is-center'
            : distance === 1
              ? ' is-near'
              : distance === 2
                ? ' is-distance-2'
                : ' is-far';
        return (
          <button
            key={opt.value}
            type="button"
            role="option"
            aria-selected={opt.value === value}
            tabIndex={-1}
            className={`wheel__opt${inline ? ' wheel__opt--inline' : ''}${opt.value === value ? ' is-on' : ''}${distanceClass}`}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}