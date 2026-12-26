import React, {
  forwardRef,
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState
} from 'react';

export interface SmoothInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string;
  onValueChange: (value: string) => void;
  onLiveChange?: (value: string) => void;
  delayMs?: number;
  flushOnEnter?: boolean;
  flushOnBlur?: boolean;
}

const MAX_EMITTED_QUEUE = 64;

/**
 * Ô nhập tách trạng thái gõ cục bộ khỏi component cha nặng (bảng nhiều dòng, form lớn).
 * - Hiển thị tức thì từng ký tự (hỗ trợ đầy đủ bộ gõ tiếng Việt IME Telex/VNI).
 * - Chặn các bản commit cũ từ startTransition ghi đè ngược ký tự mới người dùng đang gõ.
 * - Sự kiện cập nhật lên component cha được gộp debounce trong startTransition.
 */
export const SmoothInput = forwardRef<HTMLInputElement, SmoothInputProps>(
  (
    {
      value,
      onValueChange,
      onLiveChange,
      delayMs = 95,
      flushOnEnter = false,
      flushOnBlur = false,
      onKeyDown,
      onBlur,
      onFocus,
      onCompositionStart,
      onCompositionEnd,
      type = 'text',
      ...rest
    },
    ref
  ) => {
    const [localValue, setLocalValue] = useState(value);
    const localValueRef = useRef(value);
    localValueRef.current = localValue;
    const lastEmittedRef = useRef(value);
    const emittedQueueRef = useRef<string[]>([]);
    const timerRef = useRef<number | null>(null);
    const isFocusedRef = useRef(false);
    const isComposingRef = useRef(false);
    const onValueChangeRef = useRef(onValueChange);
    onValueChangeRef.current = onValueChange;
    const onLiveChangeRef = useRef(onLiveChange);
    onLiveChangeRef.current = onLiveChange;

    const clearPendingTimer = useCallback(() => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }, []);

    const pushEmitted = useCallback((nextVal: string) => {
      lastEmittedRef.current = nextVal;
      const queue = emittedQueueRef.current;
      if (queue[queue.length - 1] !== nextVal) {
        queue.push(nextVal);
        if (queue.length > MAX_EMITTED_QUEUE) {
          queue.splice(0, queue.length - MAX_EMITTED_QUEUE);
        }
      }
    }, []);

    useEffect(() => {
      if (value === lastEmittedRef.current) {
        emittedQueueRef.current.length = 0;
        return;
      }

      // Nếu value prop trùng với một giá trị cũ chính ô nhập vừa emit (do startTransition commit trễ),
      // bỏ qua để không ghi đè ngược ký tự mới người dùng đang gõ.
      const queue = emittedQueueRef.current;
      const staleIdx = queue.indexOf(value);
      if (staleIdx !== -1) {
        queue.splice(0, staleIdx + 1);
        return;
      }

      if (type === 'number' && isFocusedRef.current && value !== '' && localValueRef.current !== '') {
        const propNum = Number(value);
        const localNum = Number(localValueRef.current);
        if (Number.isFinite(propNum) && Number.isFinite(localNum) && propNum === localNum) {
          lastEmittedRef.current = value;
          queue.length = 0;
          return;
        }
      }

      // Tránh giật/hỏng dấu khi đang gõ tổ hợp tiếng Việt IME
      if (isComposingRef.current) {
        return;
      }

      clearPendingTimer();
      queue.length = 0;
      lastEmittedRef.current = value;
      localValueRef.current = value;
      setLocalValue(value);
    }, [value, type, clearPendingTimer]);

    useEffect(() => clearPendingTimer, [clearPendingTimer]);

    const commitValue = useCallback(
      (nextVal: string, sync = false) => {
        clearPendingTimer();
        if (nextVal === lastEmittedRef.current) return;
        pushEmitted(nextVal);
        if (sync) {
          onValueChangeRef.current(nextVal);
        } else {
          startTransition(() => {
            onValueChangeRef.current(nextVal);
          });
        }
      },
      [clearPendingTimer, pushEmitted]
    );

    const scheduleEmit = useCallback(
      (next: string) => {
        clearPendingTimer();
        if (next === '') {
          commitValue('');
          return;
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (isComposingRef.current) return;
          if (next === lastEmittedRef.current) return;
          pushEmitted(next);
          startTransition(() => {
            onValueChangeRef.current(next);
          });
        }, delayMs);
      },
      [clearPendingTimer, commitValue, delayMs, pushEmitted]
    );

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = e.target.value;
      localValueRef.current = next;
      setLocalValue(next);
      onLiveChangeRef.current?.(next);

      if (isComposingRef.current) {
        clearPendingTimer();
        return;
      }

      scheduleEmit(next);
    };

    const handleCompositionStart = (e: React.CompositionEvent<HTMLInputElement>) => {
      isComposingRef.current = true;
      clearPendingTimer();
      onCompositionStart?.(e);
    };

    const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
      isComposingRef.current = false;
      const next = e.currentTarget.value;
      localValueRef.current = next;
      setLocalValue(next);
      onLiveChangeRef.current?.(next);
      scheduleEmit(next);
      onCompositionEnd?.(e);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (
        flushOnEnter &&
        e.key === 'Enter' &&
        !isComposingRef.current &&
        localValueRef.current !== lastEmittedRef.current
      ) {
        commitValue(localValueRef.current, true);
      }
      onKeyDown?.(e);
    };

    const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
      isFocusedRef.current = true;
      onFocus?.(e);
    };

    const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
      isFocusedRef.current = false;
      isComposingRef.current = false;
      if (flushOnBlur && localValueRef.current !== lastEmittedRef.current) {
        commitValue(localValueRef.current, true);
      } else if (type === 'number' && localValueRef.current !== value) {
        emittedQueueRef.current.length = 0;
        lastEmittedRef.current = value;
        localValueRef.current = value;
        setLocalValue(value);
      }
      onBlur?.(e);
    };

    return (
      <input
        {...rest}
        ref={ref}
        type={type}
        value={localValue}
        onChange={handleChange}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
      />
    );
  }
);

SmoothInput.displayName = 'SmoothInput';
