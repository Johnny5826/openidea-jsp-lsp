<%@ page language="java" pageEncoding="UTF-8"%>
<%@ taglib prefix="c" uri="http://java.sun.com/jsp/jstl/core"%>
<html>
<head>
<link rel="stylesheet" href="css/site.css">
</head>
<body>
<p>${account.name}</p>
<div class="container highlight">hello</div>
<c:forEach items="${items}" var="item">${item.id}</c:forEach>
<script src="app.js"></script>
<script>calculateTotal();</script>
</body>
</html>
