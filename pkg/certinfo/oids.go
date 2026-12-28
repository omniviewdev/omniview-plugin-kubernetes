package certinfo

// The names a person knows OIDs by. An OID that is not here is shown as its dotted text: a name is never made up.

var signatureAlgorithms = map[string]string{
	"1.2.840.113549.1.1.2":    "MD2 with RSA",
	"1.2.840.113549.1.1.4":    "MD5 with RSA",
	"1.2.840.113549.1.1.5":    "SHA-1 with RSA",
	"1.2.840.113549.1.1.10":   "RSASSA-PSS",
	"1.2.840.113549.1.1.11":   "SHA-256 with RSA",
	"1.2.840.113549.1.1.12":   "SHA-384 with RSA",
	"1.2.840.113549.1.1.13":   "SHA-512 with RSA",
	"1.2.840.113549.1.1.14":   "SHA-224 with RSA",
	"1.2.840.10045.4.1":       "ECDSA with SHA-1",
	"1.2.840.10045.4.3.1":     "ECDSA with SHA-224",
	"1.2.840.10045.4.3.2":     "ECDSA with SHA-256",
	"1.2.840.10045.4.3.3":     "ECDSA with SHA-384",
	"1.2.840.10045.4.3.4":     "ECDSA with SHA-512",
	"1.2.840.10040.4.3":       "DSA with SHA-1",
	"2.16.840.1.101.3.4.3.2":  "DSA with SHA-256",
	"1.3.101.112":             "Ed25519",
	"1.3.101.113":             "Ed448",
	"1.3.14.3.2.29":           "SHA-1 with RSA (OIW)",
	"1.2.643.7.1.1.3.2":       "GOST R 34.10-2012 with Streebog-256",
	"1.2.643.7.1.1.3.3":       "GOST R 34.10-2012 with Streebog-512",
	"1.2.156.10197.1.501":     "SM2 with SM3",
	"1.2.156.10197.1.504":     "SM3 with RSA",
	"2.16.840.1.101.3.4.3.17": "ML-DSA-44",
	"2.16.840.1.101.3.4.3.18": "ML-DSA-65",
	"2.16.840.1.101.3.4.3.19": "ML-DSA-87",
}

const (
	oidRSAEncryption = "1.2.840.113549.1.1.1"
	oidRSAPSSKey     = "1.2.840.113549.1.1.10"
	oidECPublicKey   = "1.2.840.10045.2.1"
	oidDSA           = "1.2.840.10040.4.1"
	oidEd25519       = "1.3.101.112"
	oidEd448         = "1.3.101.113"
	oidX25519        = "1.3.101.110"
	oidX448          = "1.3.101.111"
)

var publicKeyAlgorithms = map[string]string{
	oidRSAEncryption: "RSA",
	oidRSAPSSKey:     "RSA",
	oidECPublicKey:   "ECDSA",
	oidDSA:           "DSA",
	oidEd25519:       "Ed25519",
	oidEd448:         "Ed448",
	oidX25519:        "X25519",
	oidX448:          "X448",
}

var curves = map[string]string{
	"1.2.840.10045.3.1.1":   "P-192",
	"1.3.132.0.33":          "P-224",
	"1.2.840.10045.3.1.7":   "P-256",
	"1.3.132.0.34":          "P-384",
	"1.3.132.0.35":          "P-521",
	"1.3.132.0.10":          "secp256k1",
	"1.3.36.3.3.2.8.1.1.7":  "brainpoolP256r1",
	"1.3.36.3.3.2.8.1.1.11": "brainpoolP384r1",
	"1.3.36.3.3.2.8.1.1.13": "brainpoolP512r1",
}

const (
	oidSubjectDirectoryAttributes = "2.5.29.9"
	oidSubjectKeyID               = "2.5.29.14"
	oidKeyUsage                   = "2.5.29.15"
	oidPrivateKeyUsagePeriod      = "2.5.29.16"
	oidSubjectAltName             = "2.5.29.17"
	oidIssuerAltName              = "2.5.29.18"
	oidBasicConstraints           = "2.5.29.19"
	oidNameConstraints            = "2.5.29.30"
	oidCRLDistributionPoints      = "2.5.29.31"
	oidCertificatePolicies        = "2.5.29.32"
	oidPolicyMappings             = "2.5.29.33"
	oidAuthorityKeyID             = "2.5.29.35"
	oidPolicyConstraints          = "2.5.29.36"
	oidExtendedKeyUsage           = "2.5.29.37"
	oidFreshestCRL                = "2.5.29.46"
	oidInhibitAnyPolicy           = "2.5.29.54"
	oidAuthorityInfoAccess        = "1.3.6.1.5.5.7.1.1"
	oidQCStatements               = "1.3.6.1.5.5.7.1.3"
	oidSubjectInfoAccess          = "1.3.6.1.5.5.7.1.11"
	oidTLSFeature                 = "1.3.6.1.5.5.7.1.24"
	oidOCSPNoCheck                = "1.3.6.1.5.5.7.48.1.5"
	oidSCTList                    = "1.3.6.1.4.1.11129.2.4.2"
	oidPrecertPoison              = "1.3.6.1.4.1.11129.2.4.3"
	oidNetscapeCertType           = "2.16.840.1.113730.1.1"
	oidNetscapeComment            = "2.16.840.1.113730.1.13"
)

var extensionNames = map[string]string{
	oidSubjectDirectoryAttributes: "Subject Directory Attributes",
	oidSubjectKeyID:               "Subject Key Identifier",
	oidKeyUsage:                   "Key Usage",
	oidPrivateKeyUsagePeriod:      "Private Key Usage Period",
	oidSubjectAltName:             "Subject Alternative Name",
	oidIssuerAltName:              "Issuer Alternative Name",
	oidBasicConstraints:           "Basic Constraints",
	oidNameConstraints:            "Name Constraints",
	oidCRLDistributionPoints:      "CRL Distribution Points",
	oidCertificatePolicies:        "Certificate Policies",
	oidPolicyMappings:             "Policy Mappings",
	oidAuthorityKeyID:             "Authority Key Identifier",
	oidPolicyConstraints:          "Policy Constraints",
	oidExtendedKeyUsage:           "Extended Key Usage",
	oidFreshestCRL:                "Freshest CRL",
	oidInhibitAnyPolicy:           "Inhibit Any Policy",
	oidAuthorityInfoAccess:        "Authority Information Access",
	oidQCStatements:               "Qualified Certificate Statements",
	oidSubjectInfoAccess:          "Subject Information Access",
	oidTLSFeature:                 "TLS Feature",
	oidOCSPNoCheck:                "OCSP No Check",
	oidSCTList:                    "Certificate Transparency SCTs",
	oidPrecertPoison:              "Certificate Transparency Precertificate Poison",
	oidNetscapeCertType:           "Netscape Certificate Type",
	oidNetscapeComment:            "Netscape Comment",
	"1.3.6.1.4.1.311.20.2":        "Microsoft Certificate Template Name",
	"1.3.6.1.4.1.311.21.7":        "Microsoft Certificate Template",
	"1.3.6.1.4.1.311.21.10":       "Microsoft Application Policies",
	"1.3.6.1.4.1.311.25.2":        "Microsoft NTDS CA Security",
	"1.3.6.1.4.1.311.21.1":        "Microsoft CA Version",
	"1.3.6.1.4.1.311.21.2":        "Microsoft Previous CA Certificate Hash",
	"2.23.140.3.1":                "CA/Browser Forum Organization Identifier",
	"1.2.840.113533.7.65.0":       "Entrust Version Information",
}

var extendedKeyUsages = map[string]string{
	"2.5.29.37.0":              "Any Extended Key Usage",
	"1.3.6.1.5.5.7.3.1":        "TLS Web Server Authentication",
	"1.3.6.1.5.5.7.3.2":        "TLS Web Client Authentication",
	"1.3.6.1.5.5.7.3.3":        "Code Signing",
	"1.3.6.1.5.5.7.3.4":        "Email Protection",
	"1.3.6.1.5.5.7.3.5":        "IPSec End System",
	"1.3.6.1.5.5.7.3.6":        "IPSec Tunnel",
	"1.3.6.1.5.5.7.3.7":        "IPSec User",
	"1.3.6.1.5.5.7.3.8":        "Time Stamping",
	"1.3.6.1.5.5.7.3.9":        "OCSP Signing",
	"1.3.6.1.5.5.7.3.10":       "DVCS",
	"1.3.6.1.5.5.7.3.13":       "EAP over PPP",
	"1.3.6.1.5.5.7.3.14":       "EAP over LAN",
	"1.3.6.1.5.5.7.3.15":       "SCVP Server",
	"1.3.6.1.5.5.7.3.16":       "SCVP Client",
	"1.3.6.1.5.5.7.3.17":       "IPSec IKE",
	"1.3.6.1.5.5.7.3.18":       "CAPWAP Access Controller",
	"1.3.6.1.5.5.7.3.19":       "CAPWAP Wireless Termination Point",
	"1.3.6.1.5.5.7.3.20":       "SIP Domain",
	"1.3.6.1.5.5.7.3.21":       "SSH Client",
	"1.3.6.1.5.5.7.3.22":       "SSH Server",
	"1.3.6.1.5.5.7.3.30":       "BGPsec Router",
	"1.3.6.1.5.5.7.3.36":       "Document Signing",
	"1.3.6.1.5.2.3.4":          "Kerberos PKINIT Client Authentication",
	"1.3.6.1.5.2.3.5":          "Kerberos PKINIT KDC",
	"2.16.840.1.113730.4.1":    "Netscape Server Gated Crypto",
	"1.3.6.1.4.1.11129.2.4.4":  "Certificate Transparency Precertificate Signing",
	"1.3.6.1.4.1.311.2.1.21":   "Microsoft Individual Code Signing",
	"1.3.6.1.4.1.311.2.1.22":   "Microsoft Commercial Code Signing",
	"1.3.6.1.4.1.311.10.3.1":   "Microsoft Trust List Signing",
	"1.3.6.1.4.1.311.10.3.2":   "Microsoft Time Stamping",
	"1.3.6.1.4.1.311.10.3.3":   "Microsoft Server Gated Crypto",
	"1.3.6.1.4.1.311.10.3.4":   "Microsoft Encrypted File System",
	"1.3.6.1.4.1.311.10.3.4.1": "Microsoft EFS Recovery",
	"1.3.6.1.4.1.311.10.3.12":  "Microsoft Document Signing",
	"1.3.6.1.4.1.311.10.3.13":  "Microsoft Lifetime Signing",
	"1.3.6.1.4.1.311.20.2.1":   "Microsoft Certificate Request Agent",
	"1.3.6.1.4.1.311.20.2.2":   "Microsoft Smart Card Logon",
	"1.3.6.1.4.1.311.54.1.2":   "Microsoft Remote Desktop Authentication",
	"1.3.6.1.4.1.311.61.1.1":   "Microsoft Kernel Mode Code Signing",
}

var accessMethods = map[string]string{
	"1.3.6.1.5.5.7.48.1": "OCSP",
	"1.3.6.1.5.5.7.48.2": "CA Issuers",
	"1.3.6.1.5.5.7.48.3": "Time Stamping",
	"1.3.6.1.5.5.7.48.4": "DVCS",
	"1.3.6.1.5.5.7.48.5": "CA Repository",
}

var policyNames = map[string]string{
	"2.5.29.32.0":    "Any Policy",
	"2.23.140.1.1":   "Extended Validation (CA/Browser Forum)",
	"2.23.140.1.2.1": "Domain Validated (CA/Browser Forum)",
	"2.23.140.1.2.2": "Organization Validated (CA/Browser Forum)",
	"2.23.140.1.2.3": "Individual Validated (CA/Browser Forum)",
	"2.23.140.1.3":   "Extended Validation Code Signing (CA/Browser Forum)",
	"2.23.140.1.4.1": "Code Signing (CA/Browser Forum)",
}

const (
	oidQualifierCPS    = "1.3.6.1.5.5.7.2.1"
	oidQualifierNotice = "1.3.6.1.5.5.7.2.2"
)

var otherNameTypes = map[string]string{
	"1.3.6.1.4.1.311.20.2.3": "User Principal Name",
	"1.3.6.1.5.2.2":          "Kerberos Principal Name",
	"1.3.6.1.5.5.7.8.5":      "XMPP Address",
	"1.3.6.1.5.5.7.8.7":      "SRV Name",
	"1.3.6.1.5.5.7.8.8":      "NAI Realm",
	"1.3.6.1.5.5.7.8.9":      "SMTP UTF-8 Mailbox",
	"1.3.6.1.5.5.7.8.4":      "Hardware Module Name",
	"1.3.6.1.4.1.311.25.1":   "Microsoft NTDS Replication GUID",
}

var tlsFeatures = map[int]string{
	5:  "status_request (OCSP Must-Staple)",
	17: "status_request_v2",
}
