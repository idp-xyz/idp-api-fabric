package domain

// SourceFaultCode names the requirement of an import that a bundle breaks.
// The values are part of the management API.
type SourceFaultCode string

const (
	FaultEntrypointMissing        SourceFaultCode = "entrypoint_missing"
	FaultInvalidFilePath          SourceFaultCode = "invalid_file_path"
	FaultInvalidFileCount         SourceFaultCode = "invalid_file_count"
	FaultDuplicateFilePath        SourceFaultCode = "duplicate_file_path"
	FaultBundleTooLarge           SourceFaultCode = "bundle_too_large"
	FaultNotUTF8                  SourceFaultCode = "not_utf8"
	FaultInvalidJSON              SourceFaultCode = "invalid_json"
	FaultInvalidYAML              SourceFaultCode = "invalid_yaml"
	FaultMultipleDocuments        SourceFaultCode = "multiple_documents"
	FaultNestingTooDeep           SourceFaultCode = "nesting_too_deep"
	FaultTooManyNodes             SourceFaultCode = "too_many_nodes"
	FaultYAMLAlias                SourceFaultCode = "yaml_alias"
	FaultUnsupportedYAMLTag       SourceFaultCode = "unsupported_yaml_tag"
	FaultNonStringKey             SourceFaultCode = "non_string_key"
	FaultDuplicateKey             SourceFaultCode = "duplicate_key"
	FaultReferenceBaseUnsupported SourceFaultCode = "reference_base_unsupported"
	FaultBothSpecifications       SourceFaultCode = "both_openapi_and_asyncapi"
	FaultSpecVersionMissing       SourceFaultCode = "spec_version_missing"
	FaultInfoIncomplete           SourceFaultCode = "info_incomplete"
	FaultInvalidReference         SourceFaultCode = "invalid_reference"
	FaultTooManyReferences        SourceFaultCode = "too_many_references"
	FaultExternalReference        SourceFaultCode = "external_reference"
	FaultReferenceFileMissing     SourceFaultCode = "reference_file_missing"
	FaultInvalidReferencePointer  SourceFaultCode = "invalid_reference_pointer"
	FaultReferenceUnresolved      SourceFaultCode = "reference_unresolved"
	FaultReferenceCycle           SourceFaultCode = "reference_cycle"
	FaultReferenceTooDeep         SourceFaultCode = "reference_too_deep"
)

// MaxFaultPointer bounds the pointer of a fault. A longer one is left out,
// not cut: a cut pointer would name another place.
const MaxFaultPointer = 256

// SourceFault says which requirement a bundle breaks and, where it is known,
// where. It carries nothing of a file but the keys a pointer is made of. It
// is an ErrInvalidSource.
type SourceFault struct {
	Code SourceFaultCode
	// File is a path of the uploaded bundle, Line counts from 1 and Pointer
	// is a JSON Pointer into the file. Each is empty where it is not known.
	File    string
	Line    int
	Pointer string
}

func (f *SourceFault) Error() string { return ErrInvalidSource.Error() + ": " + string(f.Code) }
func (f *SourceFault) Unwrap() error { return ErrInvalidSource }
