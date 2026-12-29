((call_expression function: (member_expression property: (property_identifier) @_verb)) @call
  (#any-of? @_verb "on" "once" "addListener" "emit"))
[(for_in_statement) (for_statement) (switch_body)] @block
(variable_declaration) @hoisted
(for_in_statement kind: "var") @hoisted
(arrow_function) @arrow
(class_body) @class
(class_body (method_definition) @method)
(object (method_definition) @function)
[(function_declaration) (function_expression) (generator_function) (generator_function_declaration)] @function
