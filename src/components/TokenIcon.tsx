"use client";

import { useMemo, useState } from "react";
import Image from "next/image";
import { getTokenIconCandidates } from "@/lib/formatters";

interface TokenIconProps {
  symbol: string;
  name: string;
  id?: string;
  imageUrl?: string;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Select the CoinGecko CDN size variant for an icon URL without altering other origins.
 */
export function getDisplayIconUrl(url: string, size: number): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "coin-images.coingecko.com") {
    return url;
  }
  if (size <= 24) {
    parsed.pathname = parsed.pathname.replace("/large/", "/thumb/").replace("/small/", "/thumb/");
    return parsed.toString();
  }
  if (size <= 48) {
    parsed.pathname = parsed.pathname.replace("/large/", "/small/");
    return parsed.toString();
  }
  return url;
}

/**
 * Smart Token Icon component that falls back to a Letter Avatar if the image hits a 404.
 * Guarantees a clean, premium look regardless of asset availability.
 */
export function TokenIcon({ 
  symbol, 
  name, 
  id, 
  imageUrl,
  size = 24, 
  className = "", 
  style = {} 
}: TokenIconProps) {
  const iconCandidates = useMemo(
    () => getTokenIconCandidates({ symbol, id, imageUrl }),
    [symbol, id, imageUrl],
  );
  const candidateKey = iconCandidates.join("\0");
  const [failedCandidate, setFailedCandidate] = useState({ key: "", index: 0 });
  const candidateIndex = failedCandidate.key === candidateKey ? failedCandidate.index : 0;
  const iconUrl = iconCandidates[candidateIndex];
  const displayIconUrl = iconUrl ? getDisplayIconUrl(iconUrl, size) : undefined;
  const isAvatar = !iconUrl;

  const containerStyle: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: size >= 40 ? "var(--radius-md)" : "var(--radius-sm)",
    fontSize: `${size}px`, // Used for relative sizing of letter in CSS
    ...style
  };

  // If all candidates fail, show the letter avatar.
  if (isAvatar || !iconUrl) {
    return (
      <div 
        className={`token-icon-container ${className}`} 
        style={containerStyle}
        title={`${name} (${symbol.toUpperCase()})`}
      >
        <div className="letter-avatar">
          {symbol.charAt(0).toUpperCase()}
        </div>
      </div>
    );
  }

  return (
    <div className={`token-icon-container ${className}`} style={containerStyle}>
      <Image
        src={displayIconUrl || iconUrl}
        alt={`${name} (${symbol.toUpperCase()}) icon`}
        width={size}
        height={size}
        className="img-icon"
        onError={() => setFailedCandidate({ key: candidateKey, index: candidateIndex + 1 })}
        unoptimized
      />
    </div>
  );
}
