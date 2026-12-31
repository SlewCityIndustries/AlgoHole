// The blocklists a new installation starts with. Existing installations keep the lists they have.
export const DEFAULT_LISTS = [
  "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts",
  "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/pro.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/multi.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/pro.plus.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/ultimate.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/fake.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/tif.txt",
  "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/adblock/popupads.txt",
  "https://raw.githubusercontent.com/PolishFiltersTeam/KADhosts/master/KADhosts.txt",
  "https://raw.githubusercontent.com/anudeepND/blacklist/master/adservers.txt",
  "https://v.firebog.net/hosts/AdguardDNS.txt",
  "https://v.firebog.net/hosts/static/w3kbl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/porn-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/gambling-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/tracking-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/scam-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/redirect-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/ransomware-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/phishing-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/malware-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/fraud-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/drugs-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/ads-nl.txt",
  "https://blocklistproject.github.io/Lists/alt-version/abuse-nl.txt",
];

/** Lists against malware, fraud, adult sites and the like, going by their address: names on them are never unblocked for payment. */
export const isProtective = (url: string) =>
  /malware|phishing|ransom|scam|fraud|abuse|badware|threat|fake|[/.-]tif\b|kadhosts|redirect|porn|adult|nsfw|gambl|drugs/i.test(url);

// Some of these lists block names that phones need for push notifications, so new installations allow them.
export const DEFAULT_ALLOW = ["fcm.googleapis.com", "firebaseinstallations.googleapis.com"];
