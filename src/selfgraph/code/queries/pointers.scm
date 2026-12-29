[(function_definition) (compound_statement) (for_statement) (if_statement) (while_statement) (switch_statement)] @scope
(declaration) @variable
(type_definition) @typedef
(struct_specifier body: (_)) @record
(union_specifier body: (_)) @record
(compound_literal_expression) @literal
(assignment_expression left: [(field_expression) (subscript_expression) (parenthesized_expression)]) @assignment
(call_expression function: [(field_expression) (subscript_expression) (parenthesized_expression)]) @call
(preproc_def) @macro
