type PiLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Pi Coding Agent. */
const PiLogo = ({ className = 'w-5 h-5' }: PiLogoProps) => (
  <svg
    viewBox="110 110 580 580"
    role="img"
    aria-label="Pi"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      fillRule="evenodd"
      d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"
      fill="currentColor"
    />
    <path
      d="M517.36 400 H634.72 V634.72 H517.36 Z"
      fill="currentColor"
    />
  </svg>
);

export default PiLogo;
