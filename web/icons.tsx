import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

const base = (size = 16) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  style: { flexShrink: 0, display: 'block' },
});

export const IconCursor: React.FC<IconProps> = ({ size = 16 }) => (
  <svg {...base(size)}>
    <path d="M3.2 2.4L12.6 6.7L8.3 8.2L6.8 12.5L3.2 2.4Z" />
    <path d="M8.5 8.4L12.3 12.2" />
  </svg>
);

export const IconHand: React.FC<IconProps> = ({ size = 16 }) => (
  <svg {...base(size)}>
    <path d="M6.2 7.5V3.4a1 1 0 0 1 2 0v3.6" />
    <path d="M8.2 6.8V2.8a1 1 0 0 1 2 0v4.2" />
    <path d="M10.2 7.2V4a1 1 0 0 1 2 0v5.3a4.4 4.4 0 0 1-4.4 4.4H7.1a4.3 4.3 0 0 1-3.4-1.7L2.2 9.8a1.1 1.1 0 0 1 1.6-1.4l1.4 1.2V4.6a1 1 0 0 1 2 0" />
  </svg>
);

export const IconComment: React.FC<IconProps> = ({ size = 16 }) => (
  <svg {...base(size)}>
    <path d="M3 3.2h10a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2H6.4L3.2 13.8v-2.2H3a1.2 1.2 0 0 1-1.2-1.2v-6A1.2 1.2 0 0 1 3 3.2Z" />
  </svg>
);

export const IconPlay: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <polygon points="4.5,2.8 12.8,8 4.5,13.2" fill="currentColor" stroke="none" />
  </svg>
);

export const IconPause: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <rect x="4.2" y="3" width="2.8" height="10" rx="0.8" fill="currentColor" stroke="none" />
    <rect x="9" y="3" width="2.8" height="10" rx="0.8" fill="currentColor" stroke="none" />
  </svg>
);

export const IconStop: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <rect x="3.5" y="3.5" width="9" height="9" rx="1.4" fill="currentColor" stroke="none" />
  </svg>
);

export const IconCheck: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)} strokeWidth={1.8}>
    <path d="M3.2 8.4l3.1 3.1 6.5-6.8" />
  </svg>
);

export const IconChanges: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M3.2 7.5a4.8 4.8 0 0 1 8.5-2.8" />
    <path d="M12 2.8v2.6H9.4" />
    <path d="M12.8 8.5a4.8 4.8 0 0 1-8.5 2.8" />
    <path d="M4 13.2v-2.6h2.6" />
  </svg>
);

export const IconFilm: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <rect x="2" y="3" width="12" height="10" rx="1.6" />
    <path d="M5 3v10" />
    <path d="M11 3v10" />
    <path d="M2 6.3h3" />
    <path d="M2 9.7h3" />
    <path d="M11 6.3h3" />
    <path d="M11 9.7h3" />
  </svg>
);

export const IconExternal: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M5.2 3.8h7v7" />
    <path d="M12.2 3.8L3.8 12.2" />
  </svg>
);

export const IconPlus: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M8 3.2v9.6" />
    <path d="M3.2 8h9.6" />
  </svg>
);

export const IconClose: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M4 4l8 8" />
    <path d="M12 4l-8 8" />
  </svg>
);

export const IconChevronDown: React.FC<IconProps> = ({ size = 12 }) => (
  <svg {...base(size)}>
    <path d="M4.2 6.2L8 10l3.8-3.8" />
  </svg>
);

export const IconSendUp: React.FC<IconProps> = ({ size = 15 }) => (
  <svg {...base(size)} strokeWidth={1.8}>
    <path d="M8 12.5V3.5" />
    <path d="M4.3 7.2L8 3.5l3.7 3.7" />
  </svg>
);

export const IconSparkChat: React.FC<IconProps> = ({ size = 15 }) => (
  <svg {...base(size)}>
    <path d="M8 2.3l1.3 3.4 3.4 1.3-3.4 1.3L8 11.7 6.7 8.3 3.3 7l3.4-1.3L8 2.3Z" />
    <path d="M12.6 10.8l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5.5-1.3Z" />
  </svg>
);

export const IconFit: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M2.5 5.5V3a.5.5 0 0 1 .5-.5h2.5" />
    <path d="M10.5 2.5H13a.5.5 0 0 1 .5.5v2.5" />
    <path d="M13.5 10.5V13a.5.5 0 0 1-.5.5h-2.5" />
    <path d="M5.5 13.5H3a.5.5 0 0 1-.5-.5v-2.5" />
  </svg>
);

export const IconRefresh: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.6" />
    <path d="M13.2 2.6v2.6h-2.6" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ size = 12 }) => (
  <svg {...base(size)}>
    <path d="M3 4.2h10" />
    <path d="M6.2 4.2V2.8h3.6v1.4" />
    <path d="M4.4 4.2l.6 8.6a.8.8 0 0 0 .8.7h4.4a.8.8 0 0 0 .8-.7l.6-8.6" />
  </svg>
);

// ---------- v1.2.0: театр-плеер ----------

export const IconExpand: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M9.5 2.5h4v4" />
    <path d="M13.5 2.5L9 7" />
    <path d="M6.5 13.5h-4v-4" />
    <path d="M2.5 13.5L7 9" />
  </svg>
);

export const IconVolume: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M2.5 6.2h2.4L8.2 3.4v9.2L4.9 9.8H2.5Z" />
    <path d="M10.6 5.6a3.4 3.4 0 0 1 0 4.8" />
    <path d="M12.4 3.9a5.8 5.8 0 0 1 0 8.2" />
  </svg>
);

export const IconMute: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M2.5 6.2h2.4L8.2 3.4v9.2L4.9 9.8H2.5Z" />
    <path d="M10.5 6.2l3.4 3.6" />
    <path d="M13.9 6.2l-3.4 3.6" />
  </svg>
);

export const IconLoop: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M3 7.2V6.4a2 2 0 0 1 2-2h7.6" />
    <path d="M10.8 2.6l1.8 1.8-1.8 1.8" />
    <path d="M13 8.8v.8a2 2 0 0 1-2 2H3.4" />
    <path d="M5.2 13.4l-1.8-1.8 1.8-1.8" />
  </svg>
);

export const IconFrameBack: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M3.5 3.5v9" />
    <polygon points="12.5,3.6 5.6,8 12.5,12.4" fill="currentColor" stroke="none" />
  </svg>
);

export const IconFrameForward: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <path d="M12.5 3.5v9" />
    <polygon points="3.5,3.6 10.4,8 3.5,12.4" fill="currentColor" stroke="none" />
  </svg>
);

export const IconChevronLeft: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M10 3.8L5.8 8l4.2 4.2" />
  </svg>
);

export const IconChevronRight: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M6 3.8L10.2 8 6 12.2" />
  </svg>
);

export const IconSafeArea: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <rect x="4" y="1.8" width="8" height="12.4" rx="1.4" />
    <rect x="5.4" y="4" width="4.6" height="6.6" rx="0.4" strokeDasharray="1.4 1.2" />
  </svg>
);

// v1.3.0: отмена / повтор, копирование правок, фильтр, список сцен
export const IconUndo: React.FC<IconProps> = ({ size = 15 }) => (
  <svg {...base(size)}>
    <path d="M5.6 3.4L2.6 6.4l3 3" />
    <path d="M2.8 6.4h6.4a4 4 0 0 1 0 8H7.4" />
  </svg>
);

export const IconRedo: React.FC<IconProps> = ({ size = 15 }) => (
  <svg {...base(size)}>
    <path d="M10.4 3.4l3 3-3 3" />
    <path d="M13.2 6.4H6.8a4 4 0 0 0 0 8h1.8" />
  </svg>
);

export const IconCopy: React.FC<IconProps> = ({ size = 14 }) => (
  <svg {...base(size)}>
    <rect x="5.4" y="5.4" width="8" height="8.6" rx="1.4" />
    <path d="M10.6 5.4V3.4A1.4 1.4 0 0 0 9.2 2H3.6a1.4 1.4 0 0 0-1.4 1.4v6.2A1.4 1.4 0 0 0 3.6 11h1.8" />
  </svg>
);

export const IconFilter: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)}>
    <path d="M2.4 3.2h11.2L9.4 8.4v4.4l-2.8 1.2V8.4L2.4 3.2Z" />
  </svg>
);

export const IconRows: React.FC<IconProps> = ({ size = 13 }) => (
  <svg {...base(size)}>
    <rect x="2.2" y="2.6" width="11.6" height="3.6" rx="1" />
    <rect x="2.2" y="9.8" width="11.6" height="3.6" rx="1" />
  </svg>
);
