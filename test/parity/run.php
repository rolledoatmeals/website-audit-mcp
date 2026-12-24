<?php
declare(strict_types=1);

/**
 * Runs the PHP copy of the audit engine on one HTML fixture, offline, and
 * prints the result as JSON. Called by test/parity.test.js, which runs the
 * Node engine on the same fixture and compares the two.
 *
 * Usage: php run.php /path/to/lib/audit.php /path/to/fixture.html
 *
 * The canned network below must stay identical to cannedFetcher() in
 * parity.test.js. Nothing here opens a socket.
 */

[$self, $enginePath, $fixturePath] = $argv + [null, null, null];
if (!$enginePath || !$fixturePath) {
	fwrite(STDERR, "usage: php run.php <audit.php> <fixture.html>\n");
	exit(2);
}
require $enginePath;

const PAGE = 'https://fixture.test/';
$html = file_get_contents($fixturePath);

$fetch = function (string $url, int $maxBytes = 3_000_000, int $timeout = 12, bool $headOnly = false) use ($html): array {
	$reply = fn(int $status, string $body = '', array $headers = [], ?string $finalUrl = null) => [
		'url' => $finalUrl ?? $url,
		'scheme' => parse_url($finalUrl ?? $url, PHP_URL_SCHEME),
		'status' => $status,
		'body' => $headOnly ? '' : $body,
		'headers' => $headers,
		'bytes' => $headOnly ? 0 : strlen($body),
		'seconds' => 0.2,
	];
	$path = parse_url($url, PHP_URL_PATH) ?: '/';

	if ($url === PAGE) return $reply(200, $html, ['content-encoding' => 'gzip']);
	// The plain-HTTP address redirects to the secure one, as a healthy site does.
	if ($url === 'http://fixture.test/') return $reply(200, '', [], PAGE);
	if ($path === '/robots.txt') return $reply(200, "User-agent: *\nSitemap: https://fixture.test/sitemap.xml\n");
	if (str_ends_with($path, '/missing')) return $reply(404);
	// Every other file exists and weighs 20 KB.
	return $reply(200, '', ['content-length' => '20480']);
};

echo json_encode(audit_run(PAGE, '', $fetch), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
