output "vnet_name" {
  description = "Name of the virtual network"
  value       = azurerm_virtual_network.this.name
}

output "vnet_id" {
  description = "ID of the virtual network"
  value       = azurerm_virtual_network.this.id
}

output "private_subnet_id" {
  description = "ID of the private subnet"
  value       = azurerm_subnet.private.id
}

output "public_subnet_id" {
  description = "ID of the public subnet"
  value       = azurerm_subnet.public.id
}

output "database_subnet_id" {
  description = "ID of the subnet delegated to the database engine's Flexible Server service (Microsoft.DBforPostgreSQL or Microsoft.DBforMySQL; dedicated, a delegated subnet cannot host other resources)."
  value       = azurerm_subnet.database.id
}

output "application_gateway_subnet_id" {
  description = "ID of the subnet dedicated to an Application Gateway v2 (dedicated; the service refuses a subnet that holds any other resource)."
  value       = azurerm_subnet.application_gateway.id
}

output "database_subnet_delegation" {
  description = "The Flexible Server service the database subnet is delegated to; it follows database_engine (#1450)."
  value       = local.database_delegation.service
}
