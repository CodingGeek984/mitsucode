# Detection Engineering (YARA & Sigma)

## YARA Rule Template (Static Artifact Detection)
```yara
rule Detect_Exposed_Private_Key {
  meta:
    author = "MitsuCode"
    severity = "critical"
    description = "Detects PEM private key material in build artifacts"
  strings:
    $pem_rsa = "-----BEGIN RSA PRIVATE KEY-----"
    $pem_ec = "-----BEGIN EC PRIVATE KEY-----"
    $pem_openssh = "-----BEGIN OPENSSH PRIVATE KEY-----"
  condition:
    any of them
}
```

## Sigma Rule Template (Log & Runtime Detection)
```yaml
title: Repeated Unauthorized Admin Endpoint Access
status: experimental
logsource:
  category: webserver
detection:
  selection:
    cs-uri-stem|contains:
      - '/.env'
      - '/.git/HEAD'
      - '/actuator'
    sc-status: 200
  condition: selection
level: high
```
