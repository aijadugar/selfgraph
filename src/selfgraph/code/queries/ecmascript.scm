[(catch_clause) (generator_function) (generator_function_declaration)] @local.scope

(catch_clause parameter: (identifier) @local.definition)
(shorthand_property_identifier_pattern) @local.definition
(rest_pattern (identifier) @local.definition)
(arrow_function parameter: (identifier) @local.definition)
(assignment_expression right: (function_expression name: (identifier) @local.definition))
(pair value: (function_expression name: (identifier) @local.definition))
(method_definition "get" name: (property_identifier) @local.definition.field)

(variable_declarator name: (identifier) @local.definition value: (_) @local.value)
(variable_declarator name: (identifier) @local.definition value: (await_expression (_) @local.value))
(variable_declarator name: (identifier) @local.definition value: (ternary_expression consequence: (_) @local.value))
(variable_declarator name: (identifier) @local.definition value: (ternary_expression alternative: (_) @local.value))
(assignment_expression left: (identifier) @local.definition.write right: (_) @local.value)
(assignment_expression
  left: (member_expression object: (this) property: [(property_identifier) (private_property_identifier)] @local.definition.field)
  right: (_) @local.value)
(for_in_statement left: (identifier) @local.definition.loop right: (_) @local.value)
(variable_declarator name: (identifier) @local.definition.loop value: (subscript_expression object: (_) @local.value))
(return_statement (_) @local.result)
(arguments [(arrow_function) (function_expression)] @local.callback)
(arguments [(identifier) (member_expression)] @reference)
(variable_declarator value: [(identifier) (member_expression)] @reference)
(assignment_expression right: [(identifier) (member_expression)] @reference)
(variable_declarator name: [(object_pattern) (array_pattern)] @local.destructure value: (_) @local.value)
(variable_declarator name: [(object_pattern) (array_pattern)] @local.destructure value: (await_expression (_) @local.value))
(binary_expression left: (identifier) @local.narrow "instanceof" right: [(identifier) (member_expression)] @local.type)
  @local.check

(import_statement (import_clause (identifier) @import.default) source: (string (string_fragment) @import.module))
(import_statement
  (import_clause (named_imports (import_specifier name: (_) @import.name alias: (_)? @local.definition.import)))
  source: (string (string_fragment) @import.module))
(import_statement (import_clause (namespace_import (identifier) @local.definition.import))
  source: (string (string_fragment) @import.module))
(export_statement
  (export_clause (export_specifier name: (_) @import.name alias: (_)? @local.definition.import))
  source: (string (string_fragment) @import.module)) @import.reexport
(export_statement "*" . source: (string (string_fragment) @import.module @import.star)) @import.reexport
(export_statement (namespace_export (identifier) @local.definition.import)
  source: (string (string_fragment) @import.module)) @import.reexport
(export_statement "default" declaration: (_ name: (_) @export.default))
(export_statement (export_clause (export_specifier name: (_) @export.local alias: (_) @export.alias)) !source)
(export_statement "default" value: (identifier) @export.default)
((variable_declarator name: (identifier) @local.definition.import
  value: (call_expression function: (identifier) @_require arguments: (arguments . (string (string_fragment) @import.module))))
  (#eq? @_require "require"))
((variable_declarator name: (object_pattern (shorthand_property_identifier_pattern) @import.name)
  value: (call_expression function: (identifier) @_require arguments: (arguments . (string (string_fragment) @import.module))))
  (#eq? @_require "require"))
((call_expression function: (member_expression object: (identifier) @route.named property: (property_identifier) @route.verb)
  arguments: (arguments . [(string) (template_string)] @route.path (_) @route.handler .))
  (#any-of? @route.named "app" "router")
  (#any-of? @route.verb "get" "post" "put" "patch" "delete"))
((call_expression function: (member_expression object: (identifier) @route.receiver property: (property_identifier) @route.verb)
  arguments: (arguments . [(string) (template_string)] @route.path (_) @route.handler .))
  (#any-of? @route.verb "get" "post" "put" "patch" "delete"))
((call_expression function: (member_expression object: (identifier) @route.receiver property: (property_identifier) @_route)
  arguments: (arguments . [(string) (template_string)] @route.path .)) @route.chain
  (#eq? @_route "route"))
((call_expression function: (member_expression object: (identifier) @mount.receiver property: (property_identifier) @_use)
  arguments: (arguments) @mount.args)
  (#eq? @_use "use"))
(variable_declarator name: (identifier) @route.app value: (call_expression function: (identifier) @route.factory))
((variable_declarator name: (identifier) @route.app
  value: (call_expression function: (member_expression object: (identifier) @route.factory property: (property_identifier) @_router)))
  (#eq? @_router "Router"))
((call_expression function: (identifier) @request.verb @request.client
  arguments: (arguments . [(string) (template_string)] @request.url))
  (#any-of? @request.verb "fetch" "axios"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)]
    . (object (pair key: [(property_identifier) @_key (string (string_fragment) @_key)] value: (_) @request.method))))
  (#any-of? @request.verb "fetch" "axios")
  (#eq? @_key "method"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)] . (_) @request.unknown))
  (#eq? @request.verb "fetch"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)] . (object (spread_element) @request.unknown)))
  (#eq? @request.verb "fetch"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)]
    . (object (pair key: [(computed_property_name) (string (escape_sequence))] @request.unknown))))
  (#eq? @request.verb "fetch"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)] . (object (shorthand_property_identifier) @request.unknown)))
  (#any-of? @request.verb "fetch" "axios")
  (#eq? @request.unknown "method"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . [(string) (template_string)] @request.url))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "get" "post" "put" "patch" "delete"))
((call_expression
  function: [
    (identifier) @request.verb @request.client
    (member_expression object: (identifier) @request.verb @request.client property: (property_identifier) @_request)]
  arguments: (arguments . (object (pair key: [(property_identifier) @_key (string (string_fragment) @_key)] value: [(string) (template_string)] @request.url))))
  (#eq? @request.verb "axios")
  (#eq? @_request "request")
  (#eq? @_key "url"))
((call_expression
  function: [(identifier) @request.verb (member_expression object: (identifier) @request.verb property: (property_identifier) @_request)]
  arguments: (arguments . (object (pair key: [(property_identifier) @_key (string (string_fragment) @_key)] value: (_) @request.method))))
  (#eq? @request.verb "axios")
  (#eq? @_request "request")
  (#eq? @_key "method"))
((call_expression
  function: [(identifier) @request.verb (member_expression object: (identifier) @request.verb property: (property_identifier) @_request)]
  arguments: (arguments . (object (shorthand_property_identifier) @request.unknown)))
  (#eq? @request.verb "axios")
  (#eq? @_request "request")
  (#eq? @request.unknown "method"))
((call_expression
  function: [(identifier) @request.verb (member_expression object: (identifier) @request.verb property: (property_identifier) @_request)]
  arguments: (arguments . (object [(spread_element) (pair key: [(computed_property_name) (string (escape_sequence))])] @request.dynamic)))
  (#eq? @request.verb "axios")
  (#eq? @_request "request"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)]
    . (object [(spread_element) (pair key: [(computed_property_name) (string (escape_sequence))])] @request.dynamic)))
  (#eq? @request.verb "axios"))
((call_expression function: (identifier) @request.verb
  arguments: (arguments . [(string) (template_string)] . (_) @request.dynamic))
  (#eq? @request.verb "axios"))
((call_expression
  function: [(identifier) @request.verb (member_expression object: (identifier) @request.verb property: (property_identifier) @_request)]
  arguments: (arguments (object [(shorthand_property_identifier) @_key (pair key: [(property_identifier) @_key (string (string_fragment) @_key)])] @request.dynamic)))
  (#eq? @request.verb "axios")
  (#eq? @_request "request")
  (#eq? @_key "baseURL"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . (_) . (object [(shorthand_property_identifier) @_key (pair key: [(property_identifier) @_key (string (string_fragment) @_key)])] @request.dynamic)))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "get" "delete")
  (#eq? @_key "baseURL"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . (_) . (object [(spread_element) (pair key: [(computed_property_name) (string (escape_sequence))])] @request.opaque)))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "get" "delete"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . (_) . (_) @request.opaque))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "get" "delete"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . (_) . (_) . (object [(shorthand_property_identifier) @_key (pair key: [(property_identifier) @_key (string (string_fragment) @_key)])] @request.dynamic)))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "post" "put" "patch")
  (#eq? @_key "baseURL"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . (_) . (_) . (object [(spread_element) (pair key: [(computed_property_name) (string (escape_sequence))])] @request.opaque)))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "post" "put" "patch"))
((call_expression function: (member_expression object: (identifier) @request.client property: (property_identifier) @request.verb)
  arguments: (arguments . (_) . (_) . (_) @request.opaque))
  (#eq? @request.client "axios")
  (#any-of? @request.verb "post" "put" "patch"))
