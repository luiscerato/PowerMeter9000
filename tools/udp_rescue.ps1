param(
	[ValidateSet('status', 'restart')]
	[string]$Command = 'status',
	[string]$Address = '192.168.1.90',
	[int]$Port = 4210
)

$client = [System.Net.Sockets.UdpClient]::new()
$client.Client.ReceiveTimeout = 2500
try {
	$client.Connect($Address, $Port)
	$request = $Command
	if ($Command -eq 'restart') {
		$challenge = [Text.Encoding]::ASCII.GetBytes('status')
		[void]$client.Send($challenge, $challenge.Length)
		$remote = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
		$status = [Text.Encoding]::ASCII.GetString($client.Receive([ref]$remote))
		if ($status -notmatch 'nonce=([0-9a-fA-F]{8})') { throw 'El medidor no entregó un desafío válido.' }
		$nonce = $Matches[1].ToLowerInvariant()
		if ($status -match 'auth=udp') { $prompt = 'Clave de rescate UDP' }
		elseif ($status -match 'auth=ota') { $prompt = 'Clave OTA' }
		elseif ($status -match 'auth=wifi') { $prompt = 'Clave Wi-Fi del medidor' }
		else { throw 'Configure una clave OTA o una contraseña Wi-Fi para autorizar el reinicio.' }
		$securePassword = Read-Host $prompt -AsSecureString
		$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
		try { $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
		finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
		$key = [Text.Encoding]::UTF8.GetBytes($password)
		try {
			$hmac = [Security.Cryptography.HMACSHA256]::new($key)
			$message = [Text.Encoding]::ASCII.GetBytes("pm9000-restart:$nonce")
			$signature = [BitConverter]::ToString($hmac.ComputeHash($message)).Replace('-', '').Substring(0, 16).ToLowerInvariant()
		} finally {
			if ($hmac) { $hmac.Dispose() }
			[Array]::Clear($key, 0, $key.Length)
		}
		$request += " $nonce $signature"
	}
	$bytes = [Text.Encoding]::ASCII.GetBytes($request)
	$remote = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
	[void]$client.Send($bytes, $bytes.Length)
	$response = $client.Receive([ref]$remote)
	[Text.Encoding]::ASCII.GetString($response)
}
catch [System.Net.Sockets.SocketException] {
	Write-Error "Sin respuesta UDP de $Address`:$Port. Debe estar accesible desde esta LAN."
}
finally {
	if ($password) { $password = $null }
	$client.Dispose()
}
