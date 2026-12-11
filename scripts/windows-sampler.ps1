# Samples the Windows runner every two seconds while the unit shard runs: total processor time, disk busy time and queue
# length, and the five processes that used the most processor time in the interval, with MsMpEng, which is Windows
# Defender's scanner, always listed. The diagnostic step of ci.yml starts it before the tests and keeps its CSV as an
# artifact, so a slow shard can be told apart from a quick one by what the machine was doing (#561).
param([Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Continue'
'time,cpu_total_pct,disk_busy_pct,disk_queue,top_processes,msmpeng_cpu_s' | Out-File -Encoding ascii $Out
$previous = @{}
while ($true) {
  $counters = Get-Counter '\Processor(_Total)\% Processor Time', '\PhysicalDisk(_Total)\% Disk Time', '\PhysicalDisk(_Total)\Avg. Disk Queue Length' -ErrorAction SilentlyContinue
  $values = @($counters.CounterSamples | ForEach-Object { [math]::Round($_.CookedValue, 1) })
  $now = @{}
  Get-Process | ForEach-Object { if ($_.CPU -ne $null) { $now["$($_.Id):$($_.ProcessName)"] = $_.CPU } }
  $top = $now.GetEnumerator() | ForEach-Object { [pscustomobject]@{ Name = ($_.Key -split ':', 2)[1]; Used = $_.Value - ($previous[$_.Key] | ForEach-Object { $_ }) } } | Sort-Object Used -Descending | Select-Object -First 5 | ForEach-Object { '{0}={1:N1}' -f $_.Name, $_.Used }
  $defender = (Get-Process MsMpEng -ErrorAction SilentlyContinue | Measure-Object CPU -Sum).Sum
  $previous = $now
  '{0},{1},{2},{3},"{4}",{5}' -f (Get-Date -Format 'HH:mm:ss'), $values[0], $values[1], $values[2], ($top -join ' '), $defender | Out-File -Append -Encoding ascii $Out
  Start-Sleep -Seconds 2
}
