export function ReleaseGift() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 36 36"
      className="size-[22px] overflow-visible"
    >
      <path fill="#126853" d="m6 20 12-3 12 3-12 4z" />
      <path
        fill="#33c39a"
        d="m6 20 12 2 12-2v10q0 1.5-2 2l-10 2-10-2q-2-.5-2-2z"
      />
      <path fill="#159373" d="m18 22 12-2v10q0 1.5-2 2l-10 2z" />
      <path fill="#ffd363" d="m10 20.67 4 .66v11.87l-4-.8z" />
      <path fill="#ffb532" d="m22 21.33 4-.66V32l-4 .8z" />
      <g className="home-release-sparks">
        <path
          fill="#ffb52e"
          d="M24 10q.6 4.4 5 5-4.4.6-5 5-.6-4.4-5-5 4.4-.6 5-5M32 5q.4 3.2 3.5 3.5Q32.4 9 32 12q-.4-3-3.5-3.5Q31.6 8.2 32 5"
        />
        <circle cx="15" cy="17" r="1.5" fill="#ffd363" />
      </g>
      <g className="home-release-lid">
        <path
          d="M18 14C6 14 10 3 15 9l3 5 3-5c5-6 9 5-3 5Z"
          fill="none"
          stroke="#ffb532"
          strokeWidth="2.6"
          strokeLinejoin="round"
        />
        <rect x="4" y="14" width="28" height="7" rx="2" fill="#36cfa2" />
        <path d="M4 19h28a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2" fill="#139372" />
        <path fill="#ffd363" d="M15.5 14h5v7h-5z" />
      </g>
      <g className="home-release-confetti" fill="#ffb532">
        <circle cx="2" cy="6" r="1.5" />
        <circle cx="40" cy="17" r="1.5" />
        <path
          d="m-4 18-3-2M27 0l2-4M12-3l-1-3"
          fill="none"
          stroke="#33c39a"
          strokeLinecap="round"
          strokeWidth="2.5"
        />
      </g>
    </svg>
  );
}
