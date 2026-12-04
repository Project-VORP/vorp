import { useRef, useState, useId, useEffect } from "react";
import { motion, useMotionValue, animate } from "motion/react";

/**
 * ToggleSwitch — iOS-style pill toggle with drag-to-toggle support.
 *
 * - Click or drag the thumb. Release past 50% to flip state.
 * - Hover lifts brightness; press compresses; snap is a gentle spring.
 * - Keyboard: focusable, Space / Enter flips.
 * - Accent color is configurable; defaults to white-on-dark to match VORP.
 */
export interface ToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Diameter of the thumb in px (track height matches). Default 26. */
  size?: number;
  /** Track color when ON. Default white. */
  accent?: string;
  /** Thumb color when ON (on top of `accent`). Default black. */
  accentThumb?: string;
  /** Accessible label. */
  "aria-label"?: string;
  /** Accessible labelledby id. */
  "aria-labelledby"?: string;
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
  size = 26,
  accent = "#ffffff",
  accentThumb = "#000000",
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
}: ToggleSwitchProps) {
  // Track is 2x the thumb diameter; thumb insets 3px from track edge.
  const height = size;
  const width = size * 2;
  const thumbSize = size - 6;
  const inset = 3;
  const travel = width - thumbSize - inset * 2;

  const x = useMotionValue(checked ? travel : 0);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState(false);
  const [pressed, setPressed] = useState(false);
  const dragMoved = useRef(false);
  const id = useId();

  // Keep motion value in sync with prop (when state is flipped externally,
  // or after we commit an onChange).
  useEffect(() => {
    if (dragging) return;
    animate(x, checked ? travel : 0, { type: "spring", stiffness: 500, damping: 34 });
  }, [checked, travel, x, dragging]);

  const commit = (next: boolean) => {
    if (next !== checked) onChange(next);
    else animate(x, next ? travel : 0, { type: "spring", stiffness: 500, damping: 34 });
  };

  const trackBg = checked ? accent : "rgba(255,255,255,0.12)";
  const thumbBg = checked ? accentThumb : "rgba(255,255,255,0.85)";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      disabled={disabled}
      id={id}
      onClick={() => { if (!dragMoved.current && !disabled) commit(!checked); }}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === " " || e.key === "Enter") { e.preventDefault(); commit(!checked); }
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={() => setPressed(true)}
      onMouseUp={() => setPressed(false)}
      style={{
        position: "relative",
        width, height,
        border: "none",
        padding: 0,
        borderRadius: height / 2,
        background: trackBg,
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.4 : 1,
        transition: "background 220ms cubic-bezier(0.32, 0.72, 0, 1), filter 150ms ease",
        filter: hover && !disabled ? "brightness(1.08)" : "brightness(1)",
        outline: "none",
        boxShadow: checked
          ? "inset 0 0 0 1px rgba(0,0,0,0.06)"
          : "inset 0 1px 2px rgba(0,0,0,0.25), inset 0 0 0 1px rgba(255,255,255,0.04)",
        flexShrink: 0,
      }}
      onFocus={(e) => { e.currentTarget.style.boxShadow =
        (checked ? "inset 0 0 0 1px rgba(0,0,0,0.06), " : "inset 0 1px 2px rgba(0,0,0,0.25), inset 0 0 0 1px rgba(255,255,255,0.04), ") +
        "0 0 0 3px rgba(255,255,255,0.18)"; }}
      onBlur={(e) => { e.currentTarget.style.boxShadow = checked
        ? "inset 0 0 0 1px rgba(0,0,0,0.06)"
        : "inset 0 1px 2px rgba(0,0,0,0.25), inset 0 0 0 1px rgba(255,255,255,0.04)"; }}
    >
      <motion.div
        drag={disabled ? false : "x"}
        dragConstraints={{ left: 0, right: travel }}
        dragElastic={0.04}
        dragMomentum={false}
        style={{
          position: "absolute",
          top: inset,
          left: inset,
          width: thumbSize,
          height: thumbSize,
          borderRadius: "50%",
          background: thumbBg,
          boxShadow: "0 2px 6px rgba(0,0,0,0.35), 0 1px 2px rgba(0,0,0,0.25)",
          x,
          scale: pressed && !dragging ? 0.94 : 1,
          transition: "background 220ms cubic-bezier(0.32, 0.72, 0, 1)",
          cursor: disabled ? "not-allowed" : "grab",
          touchAction: "none",
        }}
        whileDrag={{ scale: 1.06, cursor: "grabbing" }}
        onDragStart={() => { setDragging(true); dragMoved.current = false; }}
        onDrag={(_, info) => { if (Math.abs(info.offset.x) > 3) dragMoved.current = true; }}
        onDragEnd={(_, info) => {
          setDragging(false);
          const currentX = x.get() + info.velocity.x * 0.05;
          const next = currentX > travel / 2;
          commit(next);
          // Small delay so the click handler can check dragMoved before it resets
          setTimeout(() => { dragMoved.current = false; }, 0);
        }}
      />
    </button>
  );
}

export default ToggleSwitch;
